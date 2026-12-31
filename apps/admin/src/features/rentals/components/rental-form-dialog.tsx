import { useEffect } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { toast } from "sonner";
import { FormField } from "@/components/shared/form-field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useCreateRental, useUpdateRental } from "@/features/rentals/hooks";
import { useMasterCollection } from "@/features/master-data/hooks";
import { useDrivers } from "@/features/drivers/hooks";
import { cn } from "@/lib/utils";
import type { VehicleRental } from "@/types";

const WEEKDAYS = [
  { value: 0, label: "Mon" },
  { value: 1, label: "Tue" },
  { value: 2, label: "Wed" },
  { value: 3, label: "Thu" },
  { value: 4, label: "Fri" },
  { value: 5, label: "Sat" },
  { value: 6, label: "Sun" },
];

const NONE = "__none__";

const schema = z
  .object({
    // The seven the API requires, and nothing more.
    basis: z.enum(["trip", "daily"]),
    vendor: z.string().min(1, "Required"),
    registrationNumber: z.string().min(1, "Required"),
    withDriver: z.enum(["yes", "no"]),
    purpose: z.string().min(1, "Required"),
    rate: z.string().min(1, "Required"),
    startDate: z.string().min(1, "Required"),
    // Everything below is optional, on purpose — see VehicleRental.
    endDate: z.string().optional(),
    department: z.string().optional(),
    destination: z.string().optional(),
    vehicleDescription: z.string().optional(),
    driverId: z.string().optional(),
    vendorDriverName: z.string().optional(),
    vendorDriverMobile: z.string().optional(),
    operatingWeekdays: z.array(z.number()),
    fuelPaidBy: z.string().optional(),
    remarks: z.string().optional(),
  })
  .refine((v) => Number(v.rate) > 0, { path: ["rate"], message: "Must be more than zero" })
  .refine((v) => !v.endDate || v.endDate >= v.startDate, {
    path: ["endDate"],
    message: "Cannot end before it starts",
  });

type FormValues = z.infer<typeof schema>;

const emptyDefaults: FormValues = {
  basis: "trip",
  vendor: "",
  registrationNumber: "",
  withDriver: "yes",
  // The reason this feature exists, so it is what the form opens on.
  purpose: "Staff pick & drop",
  rate: "",
  startDate: new Date().toISOString().slice(0, 10),
  endDate: "",
  department: "",
  destination: "",
  vehicleDescription: "",
  driverId: "",
  vendorDriverName: "",
  vendorDriverMobile: "",
  operatingWeekdays: [],
  fuelPaidBy: "",
  remarks: "",
};

function toFormValues(rental: VehicleRental): FormValues {
  return {
    basis: rental.basis,
    vendor: rental.vendor,
    registrationNumber: rental.registrationNumber,
    withDriver: rental.withDriver ? "yes" : "no",
    purpose: rental.purpose,
    rate: String(rental.rate),
    startDate: rental.startDate,
    endDate: rental.endDate ?? "",
    department: rental.department ?? "",
    destination: rental.destination ?? "",
    vehicleDescription: rental.vehicleDescription ?? "",
    driverId: rental.driverId ?? "",
    vendorDriverName: rental.vendorDriverName ?? "",
    vendorDriverMobile: rental.vendorDriverMobile ?? "",
    operatingWeekdays: rental.operatingWeekdays ?? [],
    fuelPaidBy: rental.fuelPaidBy ?? "",
    remarks: rental.remarks ?? "",
  };
}

interface RentalFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Null to record a new one; an existing rental to amend it. */
  rental?: VehicleRental | null;
}

/**
 * One form for both shapes of hire.
 *
 * `basis` is the only branch that matters: a whole-trip rent asks for one
 * figure and a destination and is saved as already completed, while a daily
 * hire asks for a rate, an optional end date and which days it runs. Every
 * other field is optional and stays out of the way.
 */
export function RentalFormDialog({ open, onOpenChange, rental }: RentalFormDialogProps) {
  const { data: departments = [] } = useMasterCollection("departmentMasters");
  const { data: drivers = [] } = useDrivers();
  const createRental = useCreateRental();
  const updateRental = useUpdateRental();
  const form = useForm<FormValues>({ resolver: zodResolver(schema), defaultValues: emptyDefaults });

  useEffect(() => {
    if (!open) return;
    form.reset(rental ? toFormValues(rental) : emptyDefaults);
  }, [open, rental, form]);

  const values = form.watch();
  const isDaily = values.basis === "daily";

  function toggleWeekday(day: number) {
    const current = form.getValues("operatingWeekdays");
    const next = current.includes(day) ? current.filter((d) => d !== day) : [...current, day].sort();
    form.setValue("operatingWeekdays", next, { shouldValidate: true });
  }

  async function onSubmit(formValues: FormValues) {
    const payload = {
      basis: formValues.basis,
      vendor: formValues.vendor,
      registrationNumber: formValues.registrationNumber,
      withDriver: formValues.withDriver === "yes",
      purpose: formValues.purpose,
      rate: Number(formValues.rate),
      startDate: formValues.startDate,
      endDate: formValues.endDate || null,
      department: formValues.department ?? "",
      destination: formValues.destination ?? "",
      vehicleDescription: formValues.vehicleDescription ?? "",
      // A vendor's driver is not a Driver row and must never become one, so
      // only a self-drive hire can carry the FK.
      driverId: formValues.withDriver === "no" && formValues.driverId ? formValues.driverId : null,
      vendorDriverName: formValues.withDriver === "yes" ? (formValues.vendorDriverName ?? "") : "",
      vendorDriverMobile: formValues.withDriver === "yes" ? (formValues.vendorDriverMobile ?? "") : "",
      // A one-off run has no weekly pattern; the API refuses one.
      operatingWeekdays: isDaily ? formValues.operatingWeekdays : [],
      fuelPaidBy: (formValues.fuelPaidBy ?? "") as VehicleRental["fuelPaidBy"],
      remarks: formValues.remarks ?? "",
    };
    try {
      if (rental) {
        await updateRental.mutateAsync({ id: rental.id, patch: payload });
        toast.success("Rental updated.");
      } else {
        await createRental.mutateAsync(payload);
        toast.success(
          formValues.basis === "trip" ? "Rented trip recorded." : "Rental recorded.",
        );
      }
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save rental.");
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{rental ? `Edit ${rental.rentalNumber}` : "Record a Rented Vehicle"}</DialogTitle>
        </DialogHeader>
        <form key={rental?.id ?? "new"} onSubmit={form.handleSubmit(onSubmit)} className="flex flex-col gap-4">
          <FormField label="How is the rent agreed?">
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  { value: "trip", title: "Whole trip", hint: "One run, rent agreed once" },
                  { value: "daily", title: "Per day", hint: "Standing hire, rate per day" },
                ] as const
              ).map((option) => (
                <button
                  type="button"
                  key={option.value}
                  aria-pressed={values.basis === option.value}
                  onClick={() => form.setValue("basis", option.value, { shouldValidate: true })}
                  className={cn(
                    "rounded-md border p-3 text-left transition-colors",
                    values.basis === option.value
                      ? "border-primary bg-primary/10"
                      : "border-input hover:border-primary/40 hover:bg-muted",
                  )}
                >
                  <div className="text-sm font-medium">{option.title}</div>
                  <div className="text-xs text-muted-foreground">{option.hint}</div>
                </button>
              ))}
            </div>
          </FormField>

          <FormField label="Rented From" error={form.formState.errors.vendor?.message}>
            <Input {...form.register("vendor")} placeholder="e.g. Rahat Rent A Car" />
          </FormField>

          <FormField
            label="Registration Number"
            error={form.formState.errors.registrationNumber?.message}
          >
            <Input {...form.register("registrationNumber")} placeholder="e.g. LEA-4211" />
          </FormField>

          <FormField label="Driver">
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  { value: "yes", label: "With driver" },
                  { value: "no", label: "Self-drive" },
                ] as const
              ).map((option) => (
                <button
                  type="button"
                  key={option.value}
                  aria-pressed={values.withDriver === option.value}
                  onClick={() => form.setValue("withDriver", option.value, { shouldValidate: true })}
                  className={cn(
                    "h-10 rounded-md border text-sm font-medium transition-colors",
                    values.withDriver === option.value
                      ? "border-primary bg-primary/10 text-primary"
                      : "border-input text-muted-foreground hover:border-primary/40 hover:bg-muted",
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </FormField>

          {values.withDriver === "yes" ? (
            <div className="grid grid-cols-2 gap-3">
              <FormField label="Driver Name (optional)">
                <Input {...form.register("vendorDriverName")} placeholder="The vendor's driver" />
              </FormField>
              <FormField label="Driver Mobile (optional)">
                <Input {...form.register("vendorDriverMobile")} placeholder="e.g. 0300-1234567" />
              </FormField>
            </div>
          ) : (
            <FormField label="Our Driver (optional)">
              <Select
                value={values.driverId || NONE}
                onValueChange={(v) => form.setValue("driverId", v === NONE ? "" : v)}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Whoever is free that day" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>Not recorded / varies</SelectItem>
                  {drivers.map((d) => (
                    <SelectItem key={d.id} value={d.id}>
                      {d.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>
          )}

          <FormField label="Purpose" error={form.formState.errors.purpose?.message}>
            <Input {...form.register("purpose")} placeholder="e.g. Staff pick & drop" />
          </FormField>

          <FormField label={isDaily ? "Rate Per Day (PKR)" : "Total Rent (PKR)"} error={form.formState.errors.rate?.message}>
            <Input type="number" min="1" step="0.01" {...form.register("rate")} />
          </FormField>

          <div className="grid grid-cols-2 gap-3">
            <FormField label={isDaily ? "Start Date" : "Date"} error={form.formState.errors.startDate?.message}>
              <Input type="date" {...form.register("startDate")} />
            </FormField>
            <FormField
              label={isDaily ? "End Date (optional)" : "End Date (optional)"}
              error={form.formState.errors.endDate?.message}
              hint={isDaily ? "Leave blank while the hire is still running" : "Only for a multi-day run"}
            >
              <Input type="date" {...form.register("endDate")} />
            </FormField>
          </div>

          {isDaily && (
            <FormField label="Days It Runs (optional)" hint="Leave all unpicked to charge every day">
              <div className="flex flex-wrap gap-1.5">
                {WEEKDAYS.map((day) => {
                  const active = values.operatingWeekdays.includes(day.value);
                  return (
                    <button
                      type="button"
                      key={day.value}
                      onClick={() => toggleWeekday(day.value)}
                      aria-pressed={active}
                      className={cn(
                        "h-9 w-12 rounded-md border text-xs font-medium transition-colors",
                        active
                          ? "border-primary bg-primary/10 text-primary"
                          : "border-input text-muted-foreground hover:border-primary/40 hover:bg-muted",
                      )}
                    >
                      {day.label}
                    </button>
                  );
                })}
              </div>
            </FormField>
          )}

          <div className="grid grid-cols-2 gap-3">
            <FormField label="Department (optional)">
              <Select
                value={values.department || NONE}
                onValueChange={(v) => form.setValue("department", v === NONE ? "" : v)}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Select department" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>Not recorded</SelectItem>
                  {departments.map((d) => (
                    <SelectItem key={d.id} value={d.name}>
                      {d.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>
            <FormField label="Destination (optional)">
              <Input {...form.register("destination")} placeholder="e.g. Islamabad" />
            </FormField>
          </div>

          <FormField label="Vehicle (optional)" hint="As the hire company describes it">
            <Input {...form.register("vehicleDescription")} placeholder="e.g. Toyota Hiace 2019, 14-seater" />
          </FormField>

          <FormField label="Fuel Paid By (optional)">
            <Select
              value={values.fuelPaidBy || NONE}
              onValueChange={(v) => form.setValue("fuelPaidBy", v === NONE ? "" : v)}
            >
              <SelectTrigger>
                <SelectValue placeholder="Not recorded" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>Not recorded</SelectItem>
                <SelectItem value="vendor">Vendor</SelectItem>
                <SelectItem value="company">Company</SelectItem>
              </SelectContent>
            </Select>
          </FormField>

          <FormField label="Remarks (optional)">
            <Input {...form.register("remarks")} />
          </FormField>

          <DialogFooter>
            <Button type="submit" loading={createRental.isPending || updateRental.isPending} loadingText="Saving…">
              {rental ? "Save Changes" : "Record Rental"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
