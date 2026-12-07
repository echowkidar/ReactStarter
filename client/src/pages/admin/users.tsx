import { serverLogout } from "@/lib/auth";
import { useState, useEffect } from "react";
import { useLocation } from "wouter";
import { useToast } from "@/hooks/use-toast";
import { useQuery, useQueryClient, useMutation } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { isSectionLoginCode, sectionLabel, sectionOfAdmin } from "@shared/sections";


import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

import { Search as SearchIcon, Plus, Pencil, Trash2, Users, LogOut, Building } from "lucide-react";
import { Loader2 } from "lucide-react";

import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import * as z from "zod";

import AdminHeader from "@/components/layout/admin-header";
import Loading from "@/components/layout/loading";
import { DepartmentRegistrationInfo } from "@/lib/departments";

// User type
interface User {
  id: number;
  email: string;
  name: string;
  role: "superadmin" | "salary" | "department";
  departmentId?: number | null;
  departmentName?: string | null;
  userCode?: string | null;
  sectionRole?: "admin" | "assistant" | null;
}

// Form schema for creating/editing users
const userFormSchema = z.object({
  name: z.string().min(3, { message: "Name must be at least 3 characters" }),
  email: z.string().email({ message: "Please enter a valid email address" }),
  password: z.string().min(6, { message: "Password must be at least 6 characters" }).optional()
    .or(z.literal('')) // Allow empty string for editing
    .transform(val => val === '' ? undefined : val), // Convert empty string to undefined
  // "section" is only a form choice: it is saved as a Salary login with code ACC / BIL / STU
  role: z.enum(["superadmin", "salary", "section", "department"]),
  userCode: z.string().optional().nullable(),
  // Section login only: "admin" (default) or "assistant" (Dealing Assistant)
  sectionRole: z.enum(["admin", "assistant"]).optional().nullable(),
  departmentId: z.number({ coerce: true }).optional().nullable(),
}).refine((data) => {
  if (data.role === "section") return ["ACC", "BIL", "STU"].includes(String(data.userCode || ""));
  return true;
}, {
  message: "Please choose the section",
  path: ["userCode"],
}).refine((data) => {
  if (data.role === "salary") {
    // Check if userCode is present and matches 3 uppercase letters
    return !!data.userCode && /^[A-Z]{3}$/.test(data.userCode);
  }
  return true;
}, {
  message: "User Code must be exactly 3 uppercase letters",
  path: ["userCode"],
});

// Form schema for creating department names
const departmentNameFormSchema = z.object({
  dept_name: z.string().min(3, { message: "Department name must be at least 3 characters" }),
  dept_code: z.string().min(1, { message: "Department code is required" }),
  // Optional: Add regex validation for code format if needed
  // .regex(/^[A-Z0-9]+$/, { message: "Code must be uppercase letters and numbers" })
  dealingAssistantCode: z.string().optional().nullable(), // Added optional field for d_ast
});

type UserFormValues = z.infer<typeof userFormSchema>;
type DepartmentNameFormValues = z.infer<typeof departmentNameFormSchema>;

export default function AdminUsers() {
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [isAdmin, setIsAdmin] = useState(false);
  const [selectedUser, setSelectedUser] = useState<User | null>(null);
  const [isUserDialogOpen, setIsUserDialogOpen] = useState(false);
  const [isDepartmentDialogOpen, setIsDepartmentDialogOpen] = useState(false); // State for new department dialog
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [filteredDepartments, setFilteredDepartments] = useState<DepartmentRegistrationInfo[]>([]);

  // Fetch departments for department selection
  const { data: departments = [], isLoading: isLoadingDepartments } = useQuery<DepartmentRegistrationInfo[]>({
    queryKey: ["/api/departments?showAll=true"],
    queryFn: async () => {
      const response = await fetch("/api/departments?showAll=true");
      if (!response.ok) {
        throw new Error("Failed to fetch departments");
      }
      const data = await response.json();
      data.sort((a: DepartmentRegistrationInfo, b: DepartmentRegistrationInfo) => a.name.localeCompare(b.name));
      return data;
    },
  });

  // Fetch users
  const { data: users, isLoading: isLoadingUsers } = useQuery<User[]>({
    queryKey: ["/api/admin/users"],
  });

  // Fetch registered departments with permit status (for toggle switch)
  const { data: registeredDepartments = [] } = useQuery<any[]>({
    queryKey: ["/api/departments?registeredOnly=true"],
  });

  // Restore the useEffect hook for admin check
  useEffect(() => {
    // Check if user is admin
    const adminType = localStorage.getItem("adminType");
    setIsAdmin(adminType === "super");

    if (adminType !== "super") {
      // Redirect to dashboard if not super admin
      setLocation("/admin/dashboard");
      toast({
        title: "अनुमति नहीं है",
        description: "आप इस पेज को देखने के लिए अधिकृत नहीं हैं",
        variant: "destructive",
      });
    }
  }, [setLocation, toast]); // Added dependencies

  // Per-department attendance permit toggle mutation
  const toggleDeptPermit = useMutation({
    mutationFn: async ({ deptId, permitted }: { deptId: number; permitted: boolean }) => {
      await apiRequest("PATCH", `/api/departments/${deptId}/attendance-permit`, { permitted });
    },
    onSuccess: (_, { permitted }) => {
      queryClient.invalidateQueries({ queryKey: ["/api/departments?registeredOnly=true"] });
      toast({
        title: permitted ? "Attendance Enabled" : "Attendance Disabled",
        description: permitted
          ? "This department can now submit attendance reports"
          : "This department is blocked from submitting attendance reports",
      });
    },
    onError: (error: any) => {
      toast({
        variant: "destructive",
        title: "Error",
        description: error.message || "Failed to update department permission",
      });
    },
  });

  // Supplementary report permit toggle mutation
  const toggleSupplementaryPermit = useMutation({
    mutationFn: async ({ deptId, allowed }: { deptId: number; allowed: boolean }) => {
      await apiRequest("PATCH", `/api/departments/${deptId}/supplementary-permit`, { allowed });
    },
    onSuccess: (_, { allowed }) => {
      queryClient.invalidateQueries({ queryKey: ["/api/departments?registeredOnly=true"] });
      toast({
        title: allowed ? "Supplementary Report Allowed" : "Supplementary Report Disabled",
        description: allowed
          ? "This department can create ONE additional report for the current month"
          : "Supplementary report creation disabled",
      });
    },
    onError: (error: any) => {
      toast({
        variant: "destructive",
        title: "Error",
        description: error.message || "Failed to update supplementary permission",
      });
    },
  });

  // Reporting employees feature toggle (e.g. Admin Non Teaching)
  const toggleReportingPermit = useMutation({
    mutationFn: async ({ deptId, allowed }: { deptId: number; allowed: boolean }) => {
      await apiRequest("PATCH", `/api/departments/${deptId}/reporting-permit`, { allowed });
    },
    onSuccess: (_, { allowed }) => {
      queryClient.invalidateQueries({ queryKey: ["/api/departments?registeredOnly=true"] });
      toast({
        title: allowed ? "Reporting Employees Enabled" : "Reporting Employees Disabled",
        description: allowed
          ? "This department can mark reporting employees and send their separate attendance report"
          : "Reporting employees feature disabled for this department",
      });
    },
    onError: (error: any) => {
      toast({
        variant: "destructive",
        title: "Error",
        description: error.message || "Failed to update reporting permission",
      });
    },
  });

  // Setup form for creating/editing users (assuming 'form' is defined elsewhere or needs setup)
  const form = useForm<UserFormValues>({
    resolver: zodResolver(userFormSchema),
    defaultValues: {
      name: "",
      email: "",
      password: "",
      role: "department",
      departmentId: null,
    },
  });

  // Setup form for creating department names
  const departmentForm = useForm<DepartmentNameFormValues>({
    resolver: zodResolver(departmentNameFormSchema),
    defaultValues: {
      dept_name: "",
      dept_code: "",
      dealingAssistantCode: "", // Initialize the new field
    },
  });

  // Open dialog for creating/editing user
  const openUserDialog = (user?: User) => {
    if (user) {
      setSelectedUser(user);

      let targetDepartmentId: number | null = null;
      // If editing a department user, find the corresponding ID from the department_names list
      if (user.role === 'department' && user.departmentName) {
        // Find the department in the fetched list that matches the user's department name
        const matchingDept = departments.find(deptInfo => deptInfo.name === user.departmentName);
        if (matchingDept) {
          targetDepartmentId = matchingDept.id; // Use the ID from department_names (fetched list)
        } else {
          console.warn(`Could not find matching department ID for user ${user.name} with department name "${user.departmentName}". Check consistency.`);
          // Keep targetDepartmentId as null, dropdown will show placeholder
        }
      }

      form.reset({
        name: user.name,
        email: user.email,
        password: "", // Don't fill password for editing
        // A Salary login with code ACC / BIL / STU is shown as a Section login
        role: user.role === "salary" && isSectionLoginCode(user.userCode) ? "section" : user.role,
        userCode: user.userCode ?? "",
        sectionRole: user.sectionRole === "assistant" ? "assistant" : "admin",
        departmentId: targetDepartmentId, // Set the ID found from the departments list
      });
    } else {
      // Reset for creating a new user
      setSelectedUser(null);
      form.reset({
        name: "",
        email: "",
        password: "",
        role: "department",
        sectionRole: "admin",
        departmentId: null,
      });
    }
    setIsUserDialogOpen(true);
  };

  // Open dialog for creating department name
  const openDepartmentDialog = () => {
    departmentForm.reset(); // Reset form fields
    setIsDepartmentDialogOpen(true);
  };

  // Open delete confirmation dialog
  const openDeleteDialog = (user: User) => {
    setSelectedUser(user);
    setIsDeleteDialogOpen(true);
  };

  // Handle user form submission
  const onSubmitUser = async (data: UserFormValues) => {
    try {

      if (data.role === "department") {
        if (!data.departmentId) {
          toast({ title: "Error", description: "Please select a department for this user.", variant: "destructive" });
          return;
        }
        const deptId = data.departmentId;
        const selectedDept = departments.find(d => d.id === deptId);
        if (!selectedDept) {
          console.error(`Selected department ID ${deptId} not found in departments list.`);
          toast({ title: "Error", description: "Selected department not found. Please refresh and try again.", variant: "destructive" });
          return;
        }
      }

      if (data.role !== "department") {
        data.departmentId = null;
      }

      let response;
      const apiUrl = selectedUser ? `/api/admin/users/${selectedUser.id}` : "/api/admin/users";
      const method = selectedUser ? "PUT" : "POST";

      response = await fetch(apiUrl, {
        method: method,
        headers: { "Content-Type": "application/json" },
        // A Section login is stored as role "salary" with its section code
        body: JSON.stringify({
          ...data,
          role: data.role === "section" ? "salary" : data.role,
          sectionRole: data.role === "section" && data.sectionRole === "assistant" ? "assistant" : null,
        }),
      });

      let responseData;
      try {
        responseData = await response.json();
      } catch (e) {
        console.error("Failed to parse response as JSON:", e);
        responseData = { message: response.statusText };
      }

      if (!response.ok) {
        const errorMessage = responseData?.message || (selectedUser ? "Failed to update user" : "Failed to create user");
        toast({ variant: "destructive", title: "Error", description: errorMessage });
      } else {
        toast({ title: "Success", description: selectedUser ? "User updated successfully" : "User created successfully" });
        queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
        setIsUserDialogOpen(false);
      }

    } catch (error) {
      console.error("Error submitting user form:", error);
      toast({ variant: "destructive", title: "Error", description: "An unexpected error occurred." });
    }
  };

  // Handle department name form submission
  const onSubmitDepartment = async (data: DepartmentNameFormValues) => {
    try {
      // Prepare data, ensuring dealingAssistantCode is null if empty string
      const payload = {
        ...data,
        dealingAssistantCode: data.dealingAssistantCode?.trim() || null,
      };
      departmentForm.clearErrors(); // Clear previous errors

      const response = await fetch("/api/admin/department-names", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload), // Send the processed payload
      });

      const responseData = await response.json();

      if (!response.ok) {
        // Display specific error message from backend if available
        const errorMessage = responseData?.message || "Failed to create department name";
        toast({ variant: "destructive", title: "Error", description: errorMessage });
        // Optionally set form errors based on response
        if (responseData?.message?.includes("name")) {
          departmentForm.setError("dept_name", { type: "manual", message: responseData.message });
        } else if (responseData?.message?.includes("code")) {
          departmentForm.setError("dept_code", { type: "manual", message: responseData.message });
        }
      } else {
        toast({ title: "Success", description: "Department name created successfully" });
        // Invalidate the departments query to refresh the dropdown list
        queryClient.invalidateQueries({ queryKey: ["/api/departments?showAll=true"] });
        setIsDepartmentDialogOpen(false); // Close the dialog
      }
    } catch (error) {
      console.error("Error submitting department name form:", error);
      toast({ variant: "destructive", title: "Error", description: "An unexpected error occurred." });
    }
  };

  // Handle user deletion
  const handleDeleteUser = async () => {
    if (!selectedUser) return;

    try {

      const response = await fetch(`/api/admin/users/${selectedUser.id}`, {
        method: "DELETE",
      });

      let responseData;
      try {
        responseData = await response.json();
      } catch (e) {
        responseData = null;
      }


      if (!response.ok) {
        throw new Error(responseData?.message || responseData?.details || "Failed to delete user");
      }

      setIsDeleteDialogOpen(false);

      toast({
        title: "सफलता",
        description: "उपयोगकर्ता हटा दिया गया",
      });

      await queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });

      setTimeout(async () => {
        await queryClient.refetchQueries({ queryKey: ["/api/admin/users"] });
      }, 500);

    } catch (error) {
      console.error("Delete user error:", error);
      toast({
        title: "त्रुटि",
        description: `डिलीट असफल: ${error instanceof Error ? error.message : "अज्ञात त्रुटि"}`,
        variant: "destructive",
      });
    }
  };

  const handleLogout = () => {
    // Clear admin data from localStorage
    serverLogout("admin");
    localStorage.removeItem("admin");
    localStorage.removeItem("adminType");
    localStorage.removeItem("adminEmail");
    localStorage.removeItem("adminUsername");
    localStorage.removeItem("adminSessionToken");
    setLocation("/admin/login");
  };

  // Update filteredDepartments when departments data loads or searchTerm changes
  useEffect(() => {
    if (departments) {
      if (searchTerm === "") {
        setFilteredDepartments(departments);
      } else {
        setFilteredDepartments(
          departments.filter(dept =>
            dept.name && dept.name.toLowerCase().includes(searchTerm.toLowerCase())
          )
        );
      }
    }
  }, [searchTerm, departments]);

  if (isLoadingUsers) {
    return <Loading />;
  }

  const filteredUsers = users?.filter(user =>
    user.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
    user.email.toLowerCase().includes(searchTerm.toLowerCase()) ||
    (user.departmentName && user.departmentName.toLowerCase().includes(searchTerm.toLowerCase()))
  ) || [];

  const getRoleBadge = (role: string, userCode?: string | null, sectionRole?: string | null) => {
    switch (role) {
      case "superadmin":
        return <Badge className="bg-rose-100 text-rose-700">Super Admin</Badge>;
      case "salary":
        if (isSectionLoginCode(userCode)) {
          return <Badge className="bg-teal-100 text-teal-700">{sectionLabel(sectionOfAdmin(userCode))}{sectionRole === "assistant" ? " — Dealing Assistant" : ""}</Badge>;
        }
        return <Badge className="bg-emerald-100 text-emerald-700">Salary Admin</Badge>;
      case "department":
        return <Badge className="bg-blue-100 text-blue-700">Department Admin</Badge>;
      default:
        return <Badge>{role}</Badge>;
    }
  };

  return (
    <div className="min-h-screen flex flex-col">
      <AdminHeader />
      <div className="p-6 flex-1">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
          <div className="flex flex-wrap items-center gap-2 sm:gap-4">
            <h1 className="text-2xl font-bold">User Management</h1>
            <Badge variant="outline" className="text-lg">
              <Users className="h-4 w-4 mr-2" />
              Admin Section
            </Badge>
          </div>
          {/* Back to Dashboard / Logout: in the shared AdminHeader menu */}
        </div>

        <div className="mb-6">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle>User Management</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="flex flex-wrap justify-between items-center mb-4 gap-3">
                <div className="relative flex-grow min-w-[200px] max-w-sm">
                  <SearchIcon className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
                  <Input
                    placeholder="Search by name, email or department..."
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    className="pl-8"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button onClick={openDepartmentDialog} variant="outline" className="flex items-center gap-2">
                    <Building className="h-4 w-4" />
                    New Department
                  </Button>
                  <Button onClick={() => openUserDialog()} className="flex items-center gap-2">
                    <Plus className="h-4 w-4" />
                    New User
                  </Button>
                </div>
              </div>

              <div className="rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Name</TableHead>
                      <TableHead>Email</TableHead>
                      <TableHead>Role</TableHead>
                      <TableHead>Department</TableHead>
                      <TableHead>Last Login</TableHead>
                      <TableHead>Permissions</TableHead>
                      <TableHead>Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredUsers.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={6} className="text-center py-6 text-muted-foreground">
                          No users found
                        </TableCell>
                      </TableRow>
                    ) : (
                      filteredUsers.map((user) => {
                        const dept = registeredDepartments.find((d: any) => d.id === user.departmentId);
                        const lastLogin = dept?.lastLogin;
                        const formatLastLogin = (date: string | null) => {
                          if (!date) return <span className="text-muted-foreground text-xs">Never</span>;
                          const d = new Date(date);
                          const now = new Date();
                          const diffMs = now.getTime() - d.getTime();
                          const diffMins = Math.floor(diffMs / 60000);
                          const diffHours = Math.floor(diffMs / 3600000);
                          const diffDays = Math.floor(diffMs / 86400000);

                          if (diffMins < 1) return <span className="text-green-600 text-xs font-medium">Just now</span>;
                          if (diffMins < 60) return <span className="text-green-600 text-xs">{diffMins}m ago</span>;
                          if (diffHours < 24) return <span className="text-blue-600 text-xs">{diffHours}h ago</span>;
                          if (diffDays < 7) return <span className="text-yellow-600 text-xs">{diffDays}d ago</span>;
                          return <span className="text-muted-foreground text-xs">{d.toLocaleDateString()}</span>;
                        };

                        return (
                          <TableRow key={user.id}>
                            <TableCell>{user.name}</TableCell>
                            <TableCell>{user.email}</TableCell>
                            <TableCell>{getRoleBadge(user.role, user.userCode, user.sectionRole)}</TableCell>
                            <TableCell>
                              <div>
                                <div>{user.departmentName || "-"}</div>
                                {user.departmentId && dept && (
                                  <div className="text-xs text-muted-foreground">
                                    {dept.employeeCount || 0} Employees
                                  </div>
                                )}
                              </div>
                            </TableCell>
                            <TableCell>
                              {user.role === 'department' ? formatLastLogin(lastLogin) : <span className="text-muted-foreground text-xs">-</span>}
                            </TableCell>
                            <TableCell>
                              <div className="flex flex-col gap-2">
                                {user.departmentId && (() => {
                                  const isPermitted = dept ? dept.attendancePermitted !== false : true;
                                  const isSupplementaryAllowed = dept ? dept.allowSupplementaryReport === true : false;
                                  const isReportingAllowed = dept ? (dept as any).allowReportingEmployees === true : false;

                                  return (
                                    <>
                                      <div className="flex items-center justify-between gap-2" title="Attendance Submission">
                                        <span className="text-xs text-muted-foreground w-20">Attendance:</span>
                                        <Switch
                                          checked={isPermitted}
                                          onCheckedChange={(checked) =>
                                            toggleDeptPermit.mutate({
                                              deptId: user.departmentId!,
                                              permitted: checked
                                            })
                                          }
                                          disabled={toggleDeptPermit.isPending}
                                        />
                                      </div>
                                      <div className="flex items-center justify-between gap-2" title="Allow Supplementary Report (One-time)">
                                        <span className="text-xs text-muted-foreground w-20">Supp. Report:</span>
                                        <Switch
                                          checked={isSupplementaryAllowed}
                                          onCheckedChange={(checked) =>
                                            toggleSupplementaryPermit.mutate({
                                              deptId: user.departmentId!,
                                              allowed: checked
                                            })
                                          }
                                          disabled={toggleSupplementaryPermit.isPending}
                                          className="data-[state=checked]:bg-yellow-500"
                                        />
                                      </div>
                                      <div className="flex items-center justify-between gap-2" title="Allow Reporting Employees (e.g. Admin Non Teaching)">
                                        <span className="text-xs text-muted-foreground w-20">Reporting Emp:</span>
                                        <Switch
                                          checked={isReportingAllowed}
                                          onCheckedChange={(checked) => {
                                            if (window.confirm(checked
                                              ? "Enable Reporting Employees for this department? It will be able to mark employees of other departments as reporting and send their attendance."
                                              : "Disable Reporting Employees for this department?")) {
                                              toggleReportingPermit.mutate({ deptId: user.departmentId!, allowed: checked });
                                            }
                                          }}
                                          disabled={toggleReportingPermit.isPending}
                                          className="data-[state=checked]:bg-amber-600"
                                        />
                                      </div>
                                    </>
                                  );
                                })()}
                              </div>
                            </TableCell>
                            <TableCell>
                              <div className="flex items-center gap-2">
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => openUserDialog(user)}
                                  className="flex items-center gap-1"
                                >
                                  <Pencil className="h-3 w-3" />
                                  Edit
                                </Button>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => openDeleteDialog(user)}
                                  className="flex items-center gap-1 text-destructive"
                                  disabled={user.email === "admin@amu.ac.in"} // Prevent deleting super admin
                                >
                                  <Trash2 className="h-3 w-3" />
                                  Delete
                                </Button>
                              </div>
                            </TableCell>
                          </TableRow>
                        )
                      })
                    )}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>
        </div>

        {/* Create/Edit User Dialog */}
        <Dialog open={isUserDialogOpen} onOpenChange={setIsUserDialogOpen}>
          <DialogContent className="sm:max-w-[425px]">
            <DialogHeader>
              <DialogTitle>{selectedUser ? "Edit User" : "Create New User"}</DialogTitle>
              <DialogDescription>
                {selectedUser ? "Update the user details." : "Enter details for the new user."}
              </DialogDescription>
            </DialogHeader>
            <Form {...form}>
              <form onSubmit={form.handleSubmit(onSubmitUser)} className="space-y-4 py-4">
                <FormField
                  control={form.control}
                  name="name"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Name</FormLabel>
                      <FormControl>
                        <Input placeholder="User's name" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="email"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Email</FormLabel>
                      <FormControl>
                        <Input placeholder="user@example.com" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="password"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{selectedUser ? "New Password (Optional)" : "Password"}</FormLabel>
                      <FormControl>
                        <Input
                          type="password"
                          placeholder={selectedUser ? "Leave empty if unchanged" : "Enter password"}
                          {...field}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="role"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Role</FormLabel>
                      <Select onValueChange={field.onChange} defaultValue={field.value}>
                        <FormControl>
                          <SelectTrigger>
                            <SelectValue placeholder="Select role" />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          <SelectItem value="department">Department</SelectItem>
                          <SelectItem value="salary">Salary</SelectItem>
                          <SelectItem value="section">Section (Accounts / Bill / Students)</SelectItem>
                          <SelectItem value="superadmin">Super Admin</SelectItem>
                        </SelectContent>
                      </Select>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                {form.watch("role") === "section" && (
                  <FormField
                    control={form.control}
                    name="userCode"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Section</FormLabel>
                        <Select onValueChange={field.onChange} value={["ACC", "BIL", "STU"].includes(field.value || "") ? field.value! : undefined}>
                          <FormControl>
                            <SelectTrigger>
                              <SelectValue placeholder="Select section" />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            <SelectItem value="ACC">Accounts Section (also Others)</SelectItem>
                            <SelectItem value="BIL">Bill Section</SelectItem>
                            <SelectItem value="STU">Students Section</SelectItem>
                          </SelectContent>
                        </Select>
                        <p className="text-xs text-muted-foreground">Sees only its Revolving Funds or Other Similar Funds employees and reports.</p>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                )}

                {form.watch("role") === "section" && (
                  <FormField
                    control={form.control}
                    name="sectionRole"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Section role</FormLabel>
                        <Select onValueChange={(v) => { if (!v) return; field.onChange(v); }} value={field.value === "assistant" ? "assistant" : "admin"}>
                          <FormControl>
                            <SelectTrigger>
                              <SelectValue placeholder="Select section role" />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            <SelectItem value="admin">Section Admin</SelectItem>
                            <SelectItem value="assistant">Dealing Assistant</SelectItem>
                          </SelectContent>
                        </Select>
                        <p className="text-xs text-muted-foreground">A Dealing Assistant works only on the departments the section admin gives; settings, passing, cheques and release stay with the section admin.</p>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                )}

                {form.watch("role") === "salary" && (
                  <FormField
                    control={form.control}
                    name="userCode"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>User Code (3 Capital Letters)</FormLabel>
                        <FormControl>
                          <Input
                            placeholder="ABC"
                            {...field}
                            value={field.value || ''}
                            onChange={(e) => {
                              const val = e.target.value.toUpperCase().slice(0, 3);
                              if (val === '' || /^[A-Z]+$/.test(val)) {
                                field.onChange(val);
                              }
                            }}
                          />
                        </FormControl>
                        <p className="text-xs text-muted-foreground">For an Accounts, Bill or Students login choose the role "Section" instead.</p>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                )}

                {form.watch("role") === "department" && (
                  <FormField
                    control={form.control}
                    name="departmentId"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Department</FormLabel>
                        <Select
                          onValueChange={(value) => field.onChange(value ? Number(value) : null)}
                          value={field.value?.toString() ?? ""}
                        >
                          <FormControl>
                            <SelectTrigger>
                              {isLoadingDepartments ? (
                                <span className="flex items-center text-muted-foreground">
                                  <Loader2 className="h-4 w-4 mr-2 animate-spin" /> Loading...
                                </span>
                              ) : (
                                <SelectValue placeholder="Select department" />
                              )}
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent className="max-h-[300px]">
                            {isLoadingDepartments ? (
                              <SelectItem value="loading" disabled>Loading...</SelectItem>
                            ) : departments.length > 0 ? (
                              departments.map((dept) => (
                                <SelectItem key={dept.id} value={dept.id.toString()}>
                                  {dept.name}
                                </SelectItem>
                              ))
                            ) : (
                              <SelectItem value="no-dept" disabled>No departments found</SelectItem>
                            )}
                          </SelectContent>
                        </Select>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                )}
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => setIsUserDialogOpen(false)}>Cancel</Button>
                  <Button type="submit" disabled={form.formState.isSubmitting}>
                    {form.formState.isSubmitting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                    {selectedUser ? "Save Changes" : "Create User"}
                  </Button>
                </DialogFooter>
              </form>
            </Form>
          </DialogContent>
        </Dialog>

        {/* New Department Name Dialog */}
        <Dialog open={isDepartmentDialogOpen} onOpenChange={setIsDepartmentDialogOpen}>
          <DialogContent className="sm:max-w-[425px]">
            <DialogHeader>
              <DialogTitle>Create New Department Name</DialogTitle>
              <DialogDescription>
                Enter the details for the new department name entry. This will make it available for selection when creating/editing users.
              </DialogDescription>
            </DialogHeader>
            <Form {...departmentForm}>
              <form onSubmit={departmentForm.handleSubmit(onSubmitDepartment)} className="space-y-4 py-4">
                <FormField
                  control={departmentForm.control}
                  name="dept_name"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Department Name</FormLabel>
                      <FormControl>
                        <Input placeholder="e.g., Department of Physics" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={departmentForm.control}
                  name="dept_code"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Department Code</FormLabel>
                      <FormControl>
                        <Input placeholder="e.g., PHY" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={departmentForm.control}
                  name="dealingAssistantCode"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Salary Assistant (Optional)</FormLabel>
                      <FormControl>
                        <Input placeholder="e.g., SA01" {...field} value={field.value ?? ''} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => setIsDepartmentDialogOpen(false)}>Cancel</Button>
                  <Button type="submit" disabled={departmentForm.formState.isSubmitting}>
                    {departmentForm.formState.isSubmitting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                    Create Department
                  </Button>
                </DialogFooter>
              </form>
            </Form>
          </DialogContent>
        </Dialog>

        {/* Delete Confirmation Dialog */}
        <Dialog open={isDeleteDialogOpen} onOpenChange={setIsDeleteDialogOpen}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Delete User</DialogTitle>
              <DialogDescription>
                Are you sure you want to delete this user? This action cannot be undone.
              </DialogDescription>
            </DialogHeader>
            <div className="py-4">
              {selectedUser && (
                <div className="space-y-1">
                  <p><strong>Name:</strong> {selectedUser.name}</p>
                  <p><strong>Email:</strong> {selectedUser.email}</p>
                  <p><strong>Role:</strong> {selectedUser.role}</p>
                </div>
              )}
            </div>
            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => setIsDeleteDialogOpen(false)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                onClick={handleDeleteUser}
              >
                Delete
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </div>
  );
} 