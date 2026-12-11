"""How the guard tried before filing the issue.

`attempts` counted reads on a screen that had one reader. The gate phone now
offers two — a live one that reads the preview continuously and costs nothing
to keep trying, and a photo one that takes a still and runs the heavy read —
and a count alone cannot tell an administrator which of them was struggling.

Both default to 0, so every issue raised before this migration reads as
"unknown" rather than as "never tried", which is what a null would have
implied once some rows had real numbers.
"""

from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [("fleet", "0010_odometerread")]

    operations = [
        migrations.AddField(
            model_name="odometerissue",
            name="live_seconds",
            field=models.PositiveIntegerField(default=0),
        ),
        migrations.AddField(
            model_name="odometerissue",
            name="photo_reads",
            field=models.PositiveSmallIntegerField(default=0),
        ),
    ]
