import { useState, Fragment } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { getCurrentDepartment } from "@/lib/auth";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import Sidebar from "@/components/layout/sidebar";
import Header from "@/components/layout/header";
import Loading from "@/components/layout/loading";
import EmployeeForm from "@/components/forms/employee-form";
import { Plus, Eye, Pencil, Search, X, ArrowRightLeft, History, ArrowUp, ArrowDown } from "lucide-react";
import { Employee } from "@shared/schema";
import { format } from "date-fns";
import { EditEmployeeForm } from "@/components/forms/edit-employee-form";
import { Input } from "@/components/ui/input";
import { getPayLevelOrder, PAY_LEVELS } from "@/lib/pay-levels";
import { EmployeeHistoryModal } from "@/components/modals/employee-history-modal";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { showsTermExpiry, isLetterEpid } from "@shared/employeeKind";
import { fieldShown } from "@shared/fieldVisibility";
import { ReportingEmployeesPanel } from "@/components/reporting-employees-panel";
import { EpfLetterTick, uploadEpfLetter } from "@/components/forms/epf-letter-upload";

const EmployeeDetails = ({ employee, fieldSettings }: { employee: Employee; fieldSettings?: Record<string, string> }) => {
  // Salary Section staff and Revolving Funds staff (letter Employee ID) have their own switches
  const showPan = fieldShown(fieldSettings, "pan", employee.epid);
  const showBank = fieldShown(fieldSettings, "bank", employee.epid);
  const showAadhar = fieldShown(fieldSettings, "aadhar", employee.epid);

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-4">
        <div>
          <label className="text-sm font-medium text-muted-foreground">EPID</label>
          <p>{employee.epid}</p>
        </div>
        <div>
          <label className="text-sm font-medium text-muted-foreground">Name</label>
          <p>{employee.name}</p>
        </div>
        <div>
          <label className="text-sm font-medium text-muted-foreground">Designation</label>
          <p>{employee.designation}</p>
        </div>
        <div>
          <label className="text-sm font-medium text-muted-foreground">Employment Status</label>
          <p>{employee.employmentStatus}</p>
        </div>
        {showsTermExpiry(employee.epid, employee.employmentStatus) && employee.termExpiry && (
          <div>
            <label className="text-sm font-medium text-muted-foreground">Term Expiry</label>
            <p>{format(new Date(employee.termExpiry), "dd MMM yyyy")}</p>
          </div>
        )}
        {showPan && (
          <div>
            <label className="text-sm font-medium text-muted-foreground">PAN Number</label>
            <p>{employee.panNumber}</p>
          </div>
        )}
        {showBank && (
          <div>
            <label className="text-sm font-medium text-muted-foreground">Bank Account</label>
            <p>{employee.bankAccount}</p>
          </div>
        )}
        {showAadhar && (
          <div>
            <label className="text-sm font-medium text-muted-foreground">Adhar Number</label>
            <p>{employee.aadharCard}</p>
          </div>
        )}
        <div>
          <label className="text-sm font-medium text-muted-foreground">Office Memo No</label>
          <p>{employee.officeMemoNo}</p>
        </div>
        <div>
          <label className="text-sm font-medium text-muted-foreground">Joining Date</label>
          <p>{employee.joiningDate ? format(new Date(employee.joiningDate), "dd MMM yyyy") : "-"}</p>
        </div>
        <div>
          <label className="text-sm font-medium text-muted-foreground">Joining Shift</label>
          <p>{employee.joiningShift}</p>
        </div>
        <div>
          <label className="text-sm font-medium text-muted-foreground">Salary Register No</label>
          <p>{employee.salaryRegisterNo}</p>
        </div>
      </div>

      {/* Documents Section */}
      <div>
        <h3 className="text-lg font-medium mb-4">Documents</h3>
        <div className="grid grid-cols-3 gap-4">
          {showPan && (
            <div>
              <label className="text-sm font-medium text-muted-foreground">PAN Card</label>
              {employee.panCardUrl ? (
                <p>
                  <a
                    href={employee.panCardUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline"
                  >
                    View Document
                  </a>
                </p>
              ) : (
                <p className="text-muted-foreground">Not available</p>
              )}
            </div>
          )}

          {showBank && (
            <div>
              <label className="text-sm font-medium text-muted-foreground">Bank Account Proof</label>
              {employee.bankProofUrl ? (
                <p>
                  <a
                    href={employee.bankProofUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline"
                  >
                    View Document
                  </a>
                </p>
              ) : (
                <p className="text-muted-foreground">Not available</p>
              )}
            </div>
          )}

          {showAadhar && (
            <div>
              <label className="text-sm font-medium text-muted-foreground">Adhar Number</label>
              {employee.aadharCardUrl ? (
                <p>
                  <a
                    href={employee.aadharCardUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline"
                  >
                    View Document
                  </a>
                </p>
              ) : (
                <p className="text-muted-foreground">Not available</p>
              )}
            </div>
          )}

          <div>
            <label className="text-sm font-medium text-muted-foreground">Office Memo</label>
            {employee.officeMemoUrl ? (
              <p>
                <a
                  href={employee.officeMemoUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-blue-600 hover:underline"
                >
                  View Document
                </a>
              </p>
            ) : (
              <p className="text-muted-foreground">Not available</p>
            )}
          </div>

          <div>
            <label className="text-sm font-medium text-muted-foreground">Joining Report</label>
            {employee.joiningReportUrl ? (
              <p>
                <a
                  href={employee.joiningReportUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-blue-600 hover:underline"
                >
                  View Document
                </a>
              </p>
            ) : (
              <p className="text-muted-foreground">Not available</p>
            )}
          </div>

          {/* Term Extension Office Memo - Only for Probation or Temporary employees */}
          {showsTermExpiry(employee.epid, employee.employmentStatus) && (
            <div>
              <label className="text-sm font-medium text-muted-foreground">Term Extension Office Memo</label>
              {employee.termExtensionUrl ? (
                <p>
                  <a
                    href={employee.termExtensionUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline"
                  >
                    View Document
                  </a>
                </p>
              ) : (
                <p className="text-muted-foreground">Not available</p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default function Employees() {
  const { toast } = useToast();
  const department = getCurrentDepartment();
  const [isAddingEmployee, setIsAddingEmployee] = useState(false);
  const [selectedEmployee, setSelectedEmployee] = useState<Employee | null>(null);
  const [isEditDialogOpen, setIsEditDialogOpen] = useState(false);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<string[]>(["active"]);

  // Reporting employees feature (only for enabled departments, e.g. Admin Non Teaching)
  const { data: attendanceStatus } = useQuery<{ allowReportingEmployees?: boolean }>({
    queryKey: [`/api/departments/${department?.id}/attendance-status`],
    enabled: !!department?.id,
  });

  const { data: employees = [], isLoading } = useQuery<Employee[]>({
    queryKey: [`/api/departments/${department?.id}/employees`],
    queryFn: async () => {
      const response = await apiRequest("GET", `/api/departments/${department?.id}/employees`);
      return response.json();
    },
    enabled: !!department?.id
  });

  // Fetch field visibility settings
  const { data: fieldSettings } = useQuery<Record<string, string>>({
    queryKey: ["/api/admin/settings"],
  });

  // Sort employees by Pay Level (desc) -> Sort Order (asc) -> EPID (asc)
  // Wage / fund staff (EPID starting with a letter) come last, in their own section of the list
  const sortedEmployees = [...(employees || [])].sort((a, b) => {
    const groupA = isLetterEpid(a.epid) ? 1 : 0;
    const groupB = isLetterEpid(b.epid) ? 1 : 0;
    if (groupA !== groupB) return groupA - groupB;

    // Pay Level
    const payA = getPayLevelOrder(a.payLevel || "L-0");
    const payB = getPayLevelOrder(b.payLevel || "L-0");
    if (payA !== payB) return payB - payA; // Higher pay level first

    // Same pay level: use sortOrder (Custom manual sort)
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;

    // Fallback: EPID
    return a.epid.localeCompare(b.epid, undefined, { numeric: true });
  });

  // Filter employees based on search query AND status filter
  const filteredEmployees = sortedEmployees.filter(employee => {
    // 1. Filter by Status (IGNORE if there is a search query)
    // Treat null/undefined isActive as "active" for backward compatibility
    let empStatus = (employee.isActive || "active").toLowerCase();
    // Map 'disabled' backward compatibly to 'inactive'
    if (empStatus === "disabled") empStatus = "inactive";

    // If no filter selected, show all. Otherwise, check if status is included in array.
    if (!searchQuery.trim() && statusFilter.length > 0 && !statusFilter.includes(empStatus)) {
      return false;
    }

    // 2. Filter by search query
    if (searchQuery.trim()) {
      return employee.epid.toLowerCase().includes(searchQuery.toLowerCase()) ||
        employee.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        employee.designation.toLowerCase().includes(searchQuery.toLowerCase());
    }

    return true;
  });

  // Reorder Mutation
  const reorderMutation = useMutation({
    mutationFn: async (updates: { id: number; sortOrder: number }[]) => {
      await apiRequest('PATCH', '/api/admin/employees/reorder', { updates });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/departments/${department?.id}/employees`] });
    },
    onError: (error) => {
      toast({ variant: "destructive", title: "Error", description: "Failed to reorder employees" });
    }
  });

  // Up/down moves stay within the same pay level and the same section of the list
  const sameMoveGroup = (a: Employee, b: Employee) =>
    a.payLevel === b.payLevel && isLetterEpid(a.epid) === isLetterEpid(b.epid);

  const handleMove = (index: number, direction: 'up' | 'down') => {
    // Determine boundaries based on filtered list (assuming filtered list is what user sees)
    // Note: Reordering works best when showing all employees of a department (no text filter)
    if (searchQuery.trim()) {
      toast({ title: "Note", description: "Clear search to reorder employees" });
      return;
    }

    const currentEmp = filteredEmployees[index];
    const targetIndex = direction === 'up' ? index - 1 : index + 1;

    if (targetIndex < 0 || targetIndex >= filteredEmployees.length) return;

    const targetEmp = filteredEmployees[targetIndex];

    // Verify same Pay Level (and same section of the list)
    if (!sameMoveGroup(currentEmp, targetEmp)) return;

    let newCurrentOrder = targetEmp.sortOrder;
    let newTargetOrder = currentEmp.sortOrder;

    if (currentEmp.sortOrder === targetEmp.sortOrder) {
      if (direction === 'up') {
        newCurrentOrder = targetEmp.sortOrder - 1;
        newTargetOrder = targetEmp.sortOrder;
      } else {
        newCurrentOrder = targetEmp.sortOrder + 1;
        newTargetOrder = targetEmp.sortOrder;
      }
    } else {
      newCurrentOrder = targetEmp.sortOrder;
      newTargetOrder = currentEmp.sortOrder;
    }

    const updates = [
      { id: currentEmp.id, sortOrder: newCurrentOrder },
      { id: targetEmp.id, sortOrder: newTargetOrder }
    ];

    reorderMutation.mutate(updates);
  };

  const addEmployee = useMutation({
    mutationFn: async (data: any) => {
      // First check if the EPID already exists
      try {
        const response = await apiRequest("GET", `/api/departments/${department?.id}/employees`);
        const existingEmployees = await response.json();

        const existingEpid = existingEmployees.find((emp: Employee) => emp.epid === data.epid);
        if (existingEpid) {
          throw new Error("An employee with this EPID already exists. Please use a unique EPID.");
        }

        const formData = new FormData();

        // Log the form data for debugging

        // Handle file uploads - improved method
        const fileFields = {
          panCardDoc: data.panCardDoc,
          bankAccountDoc: data.bankAccountDoc,
          aadharCardDoc: data.aadharCardDoc,
          officeMemoDoc: data.officeMemoDoc,
          joiningReportDoc: data.joiningReportDoc,
          termExtensionDoc: data.termExtensionDoc,
        };

        // Process each file field
        for (const [key, value] of Object.entries(fileFields)) {
          if (value && typeof value === 'string') {
            try {
              // If it's a data URL, convert it to a blob
              if (value.startsWith('data:')) {
                const response = await fetch(value);
                const blob = await response.blob();
                const filename = `${key}-${Date.now()}.jpg`;

                // Create a File object from the blob
                const file = new File([blob], filename, { type: blob.type });
                formData.append(key, file);
              }
              // If it's a blob URL, fetch the blob and create a file
              else if (value.startsWith('blob:')) {
                const response = await fetch(value);
                const blob = await response.blob();
                const filename = `${key}-${Date.now()}.jpg`;

                // Create a File object from the blob
                const file = new File([blob], filename, { type: blob.type || 'image/jpeg' });
                formData.append(key, file);
              }
            } catch (error) {
              console.error(`Error processing ${key}:`, error);
            }
          }
        }

        // Add all other form fields
        Object.entries(data).forEach(([key, value]) => {
          if (key.endsWith("Doc") || key === "epfLetterBlob") return; // Skip document fields, already handled
          if (value !== null && value !== undefined) {
            formData.append(key, String(value));
          }
        });

        // Log FormData entries for debugging
        Array.from(formData.entries()).forEach(pair => {
        });

        // Make the API request with the FormData
        const result = await apiRequest("POST", `/api/departments/${department?.id}/employees`, formData, false);
        const created = await result.json();
        // EPF recommendation letter picked in the form: uploaded once the employee exists
        if (data.epfLetterBlob instanceof Blob && created?.id) {
          try {
            await uploadEpfLetter(created.id, data.epfLetterBlob);
          } catch (e) {
            toast({ variant: "destructive", title: "EPF letter not uploaded", description: "The employee was added. Open Edit to upload the EPF letter again." });
          }
        }
        return created;
      } catch (error) {
        if (error instanceof Error) {
          throw new Error(error.message);
        }
        throw error;
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/departments/${department?.id}/employees`] });
      setIsAddingEmployee(false);
      toast({
        title: "Success",
        description: "Employee added successfully",
      });
    },
    onError: (error) => {
      console.error("Error adding employee:", error);
      toast({
        variant: "destructive",
        title: "Error",
        description: error instanceof Error ? error.message : "Failed to add employee",
      });
    },
  });

  if (isLoading) return <Loading />;

  return (
    <div className="flex min-h-screen">
      <Sidebar className="w-64 border-r" />
      <div className="flex-1 flex flex-col min-w-0">
        <Header />
        <main className="flex-1 p-6">
          <div className="flex justify-between items-center mb-6">
            <h1 className="text-2xl font-bold">Employees</h1>
            <Dialog open={isAddingEmployee} onOpenChange={(open) => {
              setIsAddingEmployee(open);
              if (open) {
                // Reset the error state when dialog is opened
                addEmployee.reset();
              }
            }}>
              <DialogTrigger asChild>
                <Button className="bg-gradient-to-r from-primary to-primary/90 hover:to-primary">
                  <Plus className="h-4 w-4 mr-2" />
                  Add Employee
                </Button>
              </DialogTrigger>
              <DialogContent className="max-w-4xl max-h-[min(90vh,calc(100dvh-2rem))] overflow-y-auto">
                <DialogHeader>
                  <DialogTitle className="text-xl font-semibold">Add New Employee</DialogTitle>
                </DialogHeader>
                {addEmployee.error instanceof Error && (
                  <div className="bg-destructive/15 p-3 rounded-md mb-4">
                    <p className="text-destructive text-sm">{addEmployee.error.message}</p>
                  </div>
                )}
                <EmployeeForm
                  onSubmit={async (data) => {
                    await addEmployee.mutateAsync(data);
                  }}
                  isLoading={addEmployee.isPending}
                />
              </DialogContent>
            </Dialog>
          </div>

          {/* Filters row: Search and Status toggle */}
          <div className="flex flex-col sm:flex-row gap-4 mb-4 items-center justify-between">
            <div className="relative w-full sm:w-96">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                placeholder="Search by any (ID, Name, or Designation...)"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-10 pr-10"
              />
              {searchQuery && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="absolute right-2 top-1/2 -translate-y-1/2 h-7 w-7"
                  onClick={() => setSearchQuery("")}
                >
                  <X className="h-4 w-4" />
                </Button>
              )}
            </div>

            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-muted-foreground">Employees Status:</span>
              <ToggleGroup
                type="multiple"
                value={statusFilter}
                onValueChange={(v) => {
                  setStatusFilter(v);
                }}
              >
                <ToggleGroupItem value="active" aria-label="Toggle active" className="data-[state=on]:bg-green-100 data-[state=on]:text-green-800">
                  Active
                </ToggleGroupItem>
                <ToggleGroupItem value="inactive" aria-label="Toggle disabled" className="data-[state=on]:bg-orange-100 data-[state=on]:text-orange-800">
                  Disabled
                </ToggleGroupItem>
              </ToggleGroup>
            </div>
          </div>

          <div className="rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>EPID</TableHead>
                  <TableHead>Name</TableHead>
                  <TableHead>Designation</TableHead>
                  <TableHead>Employment Status</TableHead>
                  <TableHead>Pay Level</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Term Expiry</TableHead>
                  <TableHead>Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredEmployees.map((employee, idx) => (
                  <Fragment key={employee.id}>
                  {/* Heading before the first Revolving Funds or Other Similar Funds staff row */}
                  {isLetterEpid(employee.epid) && (idx === 0 || !isLetterEpid(filteredEmployees[idx - 1].epid)) && (
                    <TableRow className="bg-emerald-50 hover:bg-emerald-50">
                      <TableCell colSpan={8} className="py-2 text-sm font-semibold text-emerald-800">
                        Revolving Funds or Other Similar Funds
                        <span className="ml-2 font-normal text-emerald-700">
                          ({filteredEmployees.filter((e) => isLetterEpid(e.epid)).length}) — Employee ID starting with a letter; attendance goes in the Revolving Funds or Other Similar Funds report
                        </span>
                      </TableCell>
                    </TableRow>
                  )}
                  <TableRow>
                    <TableCell>{employee.epid}</TableCell>
                    <TableCell>
                      {employee.name}
                      {isLetterEpid(employee.epid) && <EpfLetterTick url={(employee as any).epfLetterUrl} />}
                      {(employee as any).reportingAt && (
                        <div className="mt-1">
                          <span className="inline-block rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[11px] text-amber-800">
                            Reporting at {(employee as any).reportingAt.hostDepartmentName} since {String((employee as any).reportingAt.fromDate).split("-").reverse().join("-")}
                          </span>
                        </div>
                      )}
                    </TableCell>
                    <TableCell>{employee.designation}</TableCell>
                    <TableCell>{employee.employmentStatus}</TableCell>
                    <TableCell>
                      <span className="font-medium bg-secondary/20 px-2 py-1 rounded">
                        {employee.payLevel}
                      </span>
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-1">
                        <span className={`inline-flex items-center px-2 py-1 rounded-full text-xs font-medium ${(employee.isActive || "active").toLowerCase() === "active"
                          ? "bg-green-100 text-green-800"
                          : "bg-orange-100 text-orange-800"
                          }`}>
                          {(employee.isActive || "active").toLowerCase() === "active" ? "Active" : "Disabled"}
                        </span>
                        {/* Transfer status badge */}
                        {employee.transferStatus === "pending" && (
                          <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs font-medium bg-orange-100 text-orange-800" title="Transfer Pending">
                            <ArrowRightLeft className="h-3 w-3" />
                            Transfer
                          </span>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>
                      {showsTermExpiry(employee.epid, employee.employmentStatus) &&
                        employee.termExpiry ? (
                        format(new Date(employee.termExpiry), "dd MMM yyyy")
                      ) : (
                        "-"
                      )}
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        {/* Reorder Arrows */}
                        <div className="flex flex-col mr-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6"
                            onClick={() => handleMove(filteredEmployees.indexOf(employee), 'up')}
                            disabled={
                              !!searchQuery.trim() ||
                              filteredEmployees.indexOf(employee) === 0 ||
                              (filteredEmployees.indexOf(employee) > 0 && !sameMoveGroup(filteredEmployees[filteredEmployees.indexOf(employee) - 1], employee))
                            }
                            title="Move Up"
                          >
                            <ArrowUp className="h-3 w-3" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6"
                            onClick={() => handleMove(filteredEmployees.indexOf(employee), 'down')}
                            disabled={
                              !!searchQuery.trim() ||
                              filteredEmployees.indexOf(employee) === filteredEmployees.length - 1 ||
                              (filteredEmployees.indexOf(employee) < filteredEmployees.length - 1 && !sameMoveGroup(filteredEmployees[filteredEmployees.indexOf(employee) + 1], employee))
                            }
                            title="Move Down"
                          >
                            <ArrowDown className="h-3 w-3" />
                          </Button>
                        </div>
                        <Dialog>
                          <DialogTrigger asChild>
                            <Button
                              variant="outline"
                              size="icon"
                              onClick={() => setSelectedEmployee(employee)}
                            >
                              <Eye className="h-4 w-4" />
                            </Button>
                          </DialogTrigger>
                          <DialogContent className="max-w-3xl">
                            <DialogHeader>
                              <DialogTitle>Employee Details</DialogTitle>
                            </DialogHeader>
                            {selectedEmployee && <EmployeeDetails employee={selectedEmployee} fieldSettings={fieldSettings} />}
                          </DialogContent>
                        </Dialog>

                        {/* History Button */}
                        <Button
                          variant="outline"
                          size="icon"
                          onClick={() => {
                            setSelectedEmployee(employee);
                            setIsHistoryOpen(true);
                          }}
                          title="View History"
                        >
                          <History className="h-4 w-4" />
                        </Button>

                        {/* Edit Button */}
                        <Button
                          variant="outline"
                          size="icon"
                          onClick={() => {
                            setSelectedEmployee(employee);
                            setIsEditDialogOpen(true);
                          }}
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                  </Fragment>
                ))}
                {filteredEmployees.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="text-center py-4 text-muted-foreground">
                      No employees found matching your search.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>

          {attendanceStatus?.allowReportingEmployees && department?.id && (
            <ReportingEmployeesPanel departmentId={department.id} />
          )}

          {/* Edit Employee Dialog */}
          {selectedEmployee && (
            <>
              <EditEmployeeForm
                key={selectedEmployee.id}
                employee={selectedEmployee}
                isOpen={isEditDialogOpen}
                liveUpdates
                onClose={() => {
                  setIsEditDialogOpen(false);
                  setSelectedEmployee(null);
                }}
                onSuccess={() => {
                  queryClient.invalidateQueries({ queryKey: [`/api/departments/${department?.id}/employees`] });
                  setIsEditDialogOpen(false);
                }}
              />
              <EmployeeHistoryModal
                isOpen={isHistoryOpen}
                onClose={() => setIsHistoryOpen(false)}
                employeeId={selectedEmployee.id}
                employeeName={selectedEmployee.name}
              />
            </>
          )}
        </main>
      </div>
    </div>
  );
}