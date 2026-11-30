import { useQuery } from "@tanstack/react-query";
import { listOdometerReads, type OdometerReadFilters } from "@/services/odometer-reads.service";

export function useOdometerReads(filters: OdometerReadFilters = {}) {
  return useQuery({
    queryKey: ["odometer-reads", filters],
    queryFn: () => listOdometerReads(filters),
  });
}
