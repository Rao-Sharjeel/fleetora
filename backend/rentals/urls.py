from rest_framework.routers import DefaultRouter

from rentals.views import VehicleRentalViewSet

router = DefaultRouter()
router.register("rentals", VehicleRentalViewSet, basename="rental")

urlpatterns = router.urls
