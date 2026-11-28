FROM python:3.11-slim

WORKDIR /app

# libpq-dev + gcc: needed to build psycopg (django-tenants' Postgres backend).
# tesseract-ocr: the actual OCR engine binary — pytesseract only wraps its CLI.
# Deliberately not a deep-learning-framework-based OCR (PaddleOCR/docTR/etc.) —
# those load a full neural-net runtime into memory per worker, and this droplet
# has thin RAM margin (see the gunicorn CMD below).
RUN apt-get update && apt-get install -y --no-install-recommends \
    libpq-dev gcc tesseract-ocr curl ca-certificates gnupg \
    && rm -rf /var/lib/apt/lists/*

# pg_dump, for the database backups the Administration screen takes.
#
# From PGDG rather than Debian's own package: bookworm ships
# postgresql-client 15, and pg_dump refuses outright to dump from a server
# with a newer major version — the production database is postgres:16
# (docker-compose.prod.yml). The major version here must be raised in step
# with that image, or backups start failing with a version-mismatch error.
RUN install -d /usr/share/postgresql-common/pgdg \
    && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
       https://www.postgresql.org/media/keys/ACCC4CF8.asc \
    && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] \
http://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update && apt-get install -y --no-install-recommends postgresql-client-16 \
    && rm -rf /var/lib/apt/lists/*

COPY requirements/ requirements/
RUN pip install --no-cache-dir -r requirements/prod.txt

COPY . .

ENV PYTHONUNBUFFERED=1

EXPOSE 8000

# --max-requests: recycles workers periodically so long-running Python
# processes never accumulate unbounded RSS — this droplet has thin RAM margin.
CMD ["gunicorn", "fleetora.wsgi:application", "--bind", "0.0.0.0:8000", \
     "--workers", "2", "--max-requests", "500", "--max-requests-jitter", "50", \
     "--capture-output", "--enable-stdio-inheritance", \
     "--access-logfile", "-", "--error-logfile", "-", "--log-level", "info"]
