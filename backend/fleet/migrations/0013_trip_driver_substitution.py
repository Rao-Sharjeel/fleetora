import django.db.models.deletion
from django.db import migrations, models


class Migration(migrations.Migration):
    """Records a gate-allowed driver substitution on the trip itself.

    Branched from 0012 rather than from any later local migration so that the
    deployed history stays linear. If a working copy has another 0013 of its
    own, Django will report two leaf nodes — resolve it locally with
    `manage.py makemigrations --merge`; the merge file is local-only.
    """

    dependencies = [
        ("fleet", "0012_tripscheduleexception_trip_occurrence_date_and_more"),
    ]

    operations = [
        migrations.AddField(
            model_name="trip",
            name="assigned_driver",
            field=models.ForeignKey(
                blank=True,
                null=True,
                on_delete=django.db.models.deletion.PROTECT,
                related_name="substituted_trips",
                to="fleet.driver",
            ),
        ),
        migrations.AddField(
            model_name="trip",
            name="returned_driver",
            field=models.ForeignKey(
                blank=True,
                null=True,
                on_delete=django.db.models.deletion.PROTECT,
                related_name="returned_trips",
                to="fleet.driver",
            ),
        ),
    ]
