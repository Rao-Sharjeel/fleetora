"""
Environment-agnostic settings — everything that doesn't change between dev and prod.
See dev.py / prod.py for the environment-specific overrides.
"""

from datetime import timedelta
from pathlib import Path

import environ
from corsheaders.defaults import default_headers

BASE_DIR = Path(__file__).resolve().parent.parent.parent

env = environ.Env()
env_file = BASE_DIR / ".env"
if env_file.exists():
    environ.Env.read_env(env_file)

SECRET_KEY = env("DJANGO_SECRET_KEY", default="django-insecure-dev-only-change-me")

# --- django-tenants: schema-per-tenant multi-tenancy -----------------------
# SHARED_APPS live in the public schema (shared across every tenant).
# TENANT_APPS get one fully separate copy of their tables per tenant schema.
#
# accounts (User, KioskDevice) lives in SHARED_APPS, not TENANT_APPS: identity
# is a single platform-wide table with a `tenant` FK column (user-based
# multi-tenancy — one login domain, the user's own row says which tenant they
# belong to), not one separate copy per schema. django.contrib.auth/admin/sessions
# come along with it: accounts.User inherits groups/user_permissions M2M fields
# from AbstractUser, whose through-tables FK into auth_group/auth_permission —
# those must exist in the same (public) schema or the migration fails outright.
#
# Everything else (fleet, maintenance, documents, ...) stays a TENANT_APP —
# that's where the isolation guarantee actually matters (a company's vehicles,
# trips, fuel history), and schema separation keeps protecting it exactly as
# before. Losing schema-level isolation only applies to accounts' own models;
# see accounts/views.py's tenant-filtered querysets for how that's enforced instead.
SHARED_APPS = [
    "django_tenants",
    "tenants",
    # backups: a pg_dump covers the whole cluster, so a backup is never one
    # tenant's. Its records live in the public schema, like tenants' own.
    "backups",
    "django.contrib.contenttypes",
    "django.contrib.auth",
    "django.contrib.admin",
    "django.contrib.sessions",
    "accounts",
    "storages",
]

TENANT_APPS = [
    "django.contrib.messages",
    "django.contrib.staticfiles",
    "rest_framework",
    "rest_framework_simplejwt",
    "corsheaders",
    "django_filters",
    "fleet",
    "maintenance",
    "documents",
    "requisitions",
    "alerts",
    "audit",
    "masterdata",
    "common",
]

INSTALLED_APPS = list(SHARED_APPS) + [app for app in TENANT_APPS if app not in SHARED_APPS]

TENANT_MODEL = "tenants.Tenant"
TENANT_DOMAIN_MODEL = "tenants.Domain"
PUBLIC_SCHEMA_NAME = "public"
# No PUBLIC_SCHEMA_URLCONF: with user-based multi-tenancy there's exactly one
# login domain for everyone (see bootstrap_public_tenant), always resolving to
# the public schema — so there's nothing left for a *second* urlconf to
# differentiate. Every route lives in ROOT_URLCONF (fleetora.urls); which ones
# are super-admin-only vs. tenant-user-only is enforced by each view's own
# authentication/permission classes instead (see tenants.permissions.IsSuperAdmin).
#
# That "one login domain" only works if TenantMainMiddleware actually lets an
# unmatched hostname (the login domain itself has no per-tenant Domain row —
# there's nothing to route it to) through to the public schema instead of
# 404ing. TenantAwareJWTAuthentication/KioskDeviceAuthentication then move the
# connection to the right tenant schema once the user/device is resolved.
SHOW_PUBLIC_IF_NO_TENANT_FOUND = True

DATABASE_ROUTERS = ["django_tenants.routers.TenantSyncRouter"]

MIDDLEWARE = [
    "django_tenants.middleware.main.TenantMainMiddleware",
    "corsheaders.middleware.CorsMiddleware",
    "django.middleware.security.SecurityMiddleware",
    "django.contrib.sessions.middleware.SessionMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.contrib.auth.middleware.AuthenticationMiddleware",
    "django.contrib.messages.middleware.MessageMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
]

ROOT_URLCONF = "fleetora.urls"

TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "DIRS": [],
        "APP_DIRS": True,
        "OPTIONS": {
            "context_processors": [
                "django.template.context_processors.request",
                "django.contrib.auth.context_processors.auth",
                "django.contrib.messages.context_processors.messages",
            ],
        },
    },
]

WSGI_APPLICATION = "fleetora.wsgi.application"

DATABASES = {
    "default": {
        "ENGINE": "django_tenants.postgresql_backend",
        "NAME": env("DB_NAME", default="fleetora"),
        "USER": env("DB_USER", default="fleetora"),
        "PASSWORD": env("DB_PASSWORD", default=""),
        "HOST": env("DB_HOST", default="localhost"),
        "PORT": env("DB_PORT", default="5433"),
    }
}

# Both dev and prod need this — the kiosk apps authenticate via this custom
# header, which isn't in corsheaders' default allow-list. Lives here (not just
# dev.py) so prod.py inherits it automatically instead of needing its own copy.
# x-kiosk-install-id rides alongside it on every authenticated kiosk request
# (see api-client.ts) — the browser's CORS preflight silently blocks the whole
# request if a custom header isn't allow-listed here, before Django even sees it.
CORS_ALLOW_HEADERS = [*default_headers, "x-kiosk-api-key", "x-kiosk-install-id"]

AUTH_USER_MODEL = "accounts.User"

AUTH_PASSWORD_VALIDATORS = [
    {"NAME": "django.contrib.auth.password_validation.UserAttributeSimilarityValidator"},
    {"NAME": "django.contrib.auth.password_validation.MinimumLengthValidator"},
    {"NAME": "django.contrib.auth.password_validation.CommonPasswordValidator"},
    {"NAME": "django.contrib.auth.password_validation.NumericPasswordValidator"},
]

LANGUAGE_CODE = "en-us"
TIME_ZONE = "UTC"
USE_I18N = True
USE_TZ = True

STATIC_URL = "static/"

# --- Media storage: Backblaze B2 (S3-compatible) ----------------------------
# Driver/guard photos etc. live in one shared B2 bucket rather than on local
# disk — needed once the app runs on more than one server, and avoids the
# "which server's disk is this file actually on" problem entirely. The bucket
# is private with no per-object ACLs (B2 doesn't support them), so
# S3Boto3Storage.url() returns a presigned URL good for AWS_QUERYSTRING_EXPIRE
# seconds — that's what DriverSerializer/GuardSerializer's photo_url exposes.
STORAGES = {
    "default": {
        "BACKEND": "storages.backends.s3boto3.S3Boto3Storage",
    },
    "staticfiles": {
        "BACKEND": "django.contrib.staticfiles.storage.StaticFilesStorage",
    },
}

AWS_S3_ACCESS_KEY_ID = env("B2_KEY_ID", default="")
AWS_S3_SECRET_ACCESS_KEY = env("B2_APPLICATION_KEY", default="")
AWS_STORAGE_BUCKET_NAME = env("B2_BUCKET_NAME", default="drive-media")
AWS_S3_REGION_NAME = env("B2_REGION_NAME", default="eu-central-003")
AWS_S3_ENDPOINT_URL = env("B2_ENDPOINT_URL", default=f"https://s3.{AWS_S3_REGION_NAME}.backblazeb2.com")
AWS_DEFAULT_ACL = None
AWS_QUERYSTRING_EXPIRE = 3600
AWS_S3_FILE_OVERWRITE = False

# --- Database backups -------------------------------------------------------
# Defaults to the media bucket, under its own db/ prefix. That bucket is
# private and its objects reach browsers only as presigned URLs built from a
# model's own FileField, so nothing in the app can hand out a key under this
# prefix — a dump is reachable only by something already holding the B2
# credentials.
#
# The one thing that would change: making this bucket public-read, which is a
# normal enough thing to do to a media bucket to serve images without
# presigning. Do that and every dump becomes downloadable by anyone who can
# guess a key. If that is ever on the table, set B2_BACKUP_BUCKET_NAME to a
# separate private bucket first — the code needs nothing else.
B2_BACKUP_BUCKET_NAME = env("B2_BACKUP_BUCKET_NAME", default="") or AWS_STORAGE_BUCKET_NAME
B2_BACKUP_PREFIX = env("B2_BACKUP_PREFIX", default="db/")

# --- Paid vision-model fallback for odometer reading -------------------------
#
# Off unless ODOMETER_AI_ENABLED is set. See fleet/ai_odometer.py for where it
# sits in the reading chain: it is called only for a photo the phone's own OCR
# declined, which is roughly 1 capture in 8, and never for one it read.
#
# ANTHROPIC_API_KEY is optional: left empty, the SDK resolves a credential from
# the environment instead, which is how the eval harness runs against a
# developer's `ant auth login` profile. A server sets it explicitly.
#
# Every call costs money and the endpoint that triggers it is reachable by any
# paired gate phone, so ODOMETER_AI_DAILY_LIMIT is a hard per-tenant-per-day
# ceiling. It is there to bound a retry loop or a stuck kiosk, not to ration
# honest use — a busy gate makes a few dozen captures a day and declines a
# handful of them. Set it to 0 to disable the ceiling.
ODOMETER_AI_ENABLED = env.bool("ODOMETER_AI_ENABLED", default=False)
ODOMETER_AI_API_KEY = env("ANTHROPIC_API_KEY", default="")
ODOMETER_AI_MODEL = env("ODOMETER_AI_MODEL", default="claude-haiku-5-5")
# Seconds. Past this the retake the guard would have done anyway is faster.
ODOMETER_AI_TIMEOUT = env.float("ODOMETER_AI_TIMEOUT", default=25.0)
ODOMETER_AI_DAILY_LIMIT = env.int("ODOMETER_AI_DAILY_LIMIT", default=200)

DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"

REST_FRAMEWORK = {
    "DEFAULT_AUTHENTICATION_CLASSES": [
        "accounts.authentication.TenantAwareJWTAuthentication",
        "accounts.authentication.KioskDeviceAuthentication",
    ],
    "DEFAULT_PERMISSION_CLASSES": ["rest_framework.permissions.IsAuthenticated"],
    "DEFAULT_FILTER_BACKENDS": [
        "django_filters.rest_framework.DjangoFilterBackend",
        "rest_framework.filters.SearchFilter",
        "rest_framework.filters.OrderingFilter",
    ],
    "DATETIME_FORMAT": "iso-8601",
    # Unbounded list endpoints are fine against seed data and a liability against
    # a real fleet's trip/fuel history.
    "DEFAULT_PAGINATION_CLASS": "rest_framework.pagination.PageNumberPagination",
    "PAGE_SIZE": 50,
    # DRF's default renders DecimalFields as JSON strings ("18500.00"). Every TS
    # interface types these as `number` (FuelEntry.litres/ratePerLitre/total,
    # MaintenanceRecord.totalCost, ...) and does real arithmetic on them client-side
    # (vehicleFuelStats, dashboard/report aggregation) — a string there silently
    # turns `sum + entry.total` into string concatenation, not addition.
    "COERCE_DECIMAL_TO_STRING": False,
    # Serializers stay Pythonic snake_case; the JSON wire format is camelCase,
    # matching every TS interface in src/types/index.ts field-for-field.
    "DEFAULT_RENDERER_CLASSES": [
        "djangorestframework_camel_case.render.CamelCaseJSONRenderer",
        "djangorestframework_camel_case.render.CamelCaseBrowsableAPIRenderer",
    ],
    # Only the kiosk release endpoint is throttled. It is the one place an
    # unauthenticated-ish caller (a device, not a user) guesses at a secret,
    # and the password is short enough to be typed on a phone at a gate.
    "DEFAULT_THROTTLE_RATES": {"kiosk-release": "10/hour"},
    "DEFAULT_PARSER_CLASSES": [
        "djangorestframework_camel_case.parser.CamelCaseJSONParser",
    ],
}
JSON_CAMEL_CASE = {"REPLACE_INPUT_KEY_WITH_ERROR_KEY": True}

SIMPLE_JWT = {
    "ACCESS_TOKEN_LIFETIME": timedelta(minutes=30),
    "REFRESH_TOKEN_LIFETIME": timedelta(days=7),
    "ROTATE_REFRESH_TOKENS": True,
}
