import { useQuery, useMutation } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { ArrowLeft, CreditCard, Building2, Fingerprint, GraduationCap, Database, ChevronRight, CalendarClock } from "lucide-react";
import AdminHeader from "@/components/layout/admin-header";
import Loading from "@/components/layout/loading";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { UsefulDownloadsManager } from "@/components/admin/useful-downloads-manager";
import { SalaryRegisterManager } from "@/components/admin/salary-register-manager";
import { SettingsPinGate } from "@/components/admin/settings-pin-gate";
import { fieldShown, FUND_KEY, type VisField } from "@shared/fieldVisibility";

type Settings = Record<string, string>;

export default function AdminSettings() {
    const [, setLocation] = useLocation();
    const { toast } = useToast();

    const { data: settings, isLoading } = useQuery<Settings>({
        queryKey: ["/api/admin/settings"],
    });

    const updateSetting = useMutation({
        mutationFn: async ({ key, value }: { key: string; value: string }) => {
            await apiRequest("PATCH", "/api/admin/settings", { key, value });
        },
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: ["/api/admin/settings"] });
            toast({ title: "Setting updated", description: "Changes saved successfully." });
        },
        onError: (err: any) => {
            toast({ variant: "destructive", title: "Error", description: err?.message || "Failed to update setting." });
        },
    });

    if (isLoading) return <Loading />;

    const isEnabled = (key: string) => settings?.[key] === "true";

    const toggleSetting = (key: string) => {
        const newValue = isEnabled(key) ? "false" : "true";
        updateSetting.mutate({ key, value: newValue });
    };

    const fieldConfig = [
        {
            key: "show_pan_field",
            label: "PAN Number",
            description: "Show PAN Number field and PAN Card document upload in employee forms",
            icon: CreditCard,
            color: "text-blue-600",
        },
        {
            key: "show_bank_field",
            label: "Bank Account",
            description: "Show Bank Account, Bank Name, IFSC and Bank Account Proof document upload in employee forms",
            icon: Building2,
            color: "text-green-600",
        },
        {
            key: "show_aadhar_field",
            label: "Aadhar Number",
            description: "Show Aadhar Number field and Aadhar Card document upload in employee forms",
            icon: Fingerprint,
            color: "text-purple-600",
        },
        {
            key: "show_employee_category_field",
            label: "Employee Category",
            description: "Show Teaching / Non-Teaching in employee forms (filled from the Oracle payroll master)",
            icon: GraduationCap,
            color: "text-amber-600",
        },
    ];

    // Revolving Funds staff (letter Employee ID): their own switches
    const fundFieldConfig: Array<{ key: string; field: VisField; label: string; description: string; icon: any; color: string }> = [
        { key: FUND_KEY.bank, field: "bank", label: "Bank Account", description: "Bank Account and Bank Account Proof upload for Revolving Funds staff (bank name, branch and IFSC are in the Wages payroll part)", icon: Building2, color: "text-green-600" },
        { key: FUND_KEY.pan, field: "pan", label: "PAN Number", description: "PAN Number and PAN Card upload for Revolving Funds staff", icon: CreditCard, color: "text-blue-600" },
        { key: FUND_KEY.aadhar, field: "aadhar", label: "Aadhar Number", description: "Aadhar Number and Aadhar Card upload for Revolving Funds staff", icon: Fingerprint, color: "text-purple-600" },
    ];

    return (
        <div className="min-h-screen flex flex-col">
            <AdminHeader />
            <div className="p-6 flex-1">
                <div className="flex items-center justify-between mb-6">
                    <h1 className="text-2xl font-bold">Settings</h1>
                    <Button variant="outline" onClick={() => window.history.back()}>
                        <ArrowLeft className="h-4 w-4 mr-2" />
                        Back
                    </Button>
                </div>

                <SettingsPinGate>
                <Card className="max-w-2xl mb-6">
                    <CardContent className="pt-6 flex items-center gap-4">
                        <div className="p-2 rounded-full bg-slate-100 text-indigo-600"><Database className="h-5 w-5" /></div>
                        <div className="flex-1">
                            <Label className="text-base font-medium">Sync</Label>
                            <p className="text-sm text-muted-foreground">
                                Compare employees with the Oracle payroll master and update them (needs the oracle-sync container running).
                            </p>
                        </div>
                        <Button onClick={() => setLocation("/admin/settings/oracle-sync")}>
                            Open <ChevronRight className="h-4 w-4 ml-1" />
                        </Button>
                    </CardContent>
                </Card>
                <Card className="max-w-2xl mb-6">
                    <CardContent className="pt-6 flex items-center gap-4">
                        <div className="p-2 rounded-full bg-slate-100 text-rose-600"><CalendarClock className="h-5 w-5" /></div>
                        <div className="flex-1">
                            <Label className="text-base font-medium">Attendance Term Check</Label>
                            <p className="text-sm text-muted-foreground">
                                When creating an attendance report, warn about Temporary / Probation employees whose term ends
                                before the attendance period, and let the department extend the term or give a reason.
                                Switched off, reports are created as before, without this check.
                            </p>
                        </div>
                        <Switch
                            checked={settings?.attendance_term_check !== "false"}
                            onCheckedChange={(on) => updateSetting.mutate({ key: "attendance_term_check", value: on ? "true" : "false" })}
                            disabled={updateSetting.isPending}
                        />
                    </CardContent>
                </Card>
                <Card className="max-w-2xl mb-6">
                    <CardContent className="pt-6 flex items-center gap-4">
                        <div className="p-2 rounded-full bg-slate-100 text-orange-600"><CalendarClock className="h-5 w-5" /></div>
                        <div className="flex-1">
                            <Label className="text-base font-medium">Attendance Retirement Check</Label>
                            <p className="text-sm text-muted-foreground">
                                Departments cannot send attendance after a non-re-employed employee's retirement date, and the retirement month gets the Dues / No Dues remark.
                            </p>
                        </div>
                        <Switch
                            checked={settings?.attendance_retirement_check !== "false"}
                            onCheckedChange={(on) => updateSetting.mutate({ key: "attendance_retirement_check", value: on ? "true" : "false" })}
                            disabled={updateSetting.isPending}
                        />
                    </CardContent>
                </Card>
                <Card className="max-w-2xl">
                    <CardHeader>
                        <CardTitle className="text-lg">Employee Form Field Visibility</CardTitle>
                        <p className="text-sm text-muted-foreground">
                            Control which identification fields are visible in employee forms across both admin and department dashboards.
                            Hidden fields will not appear in Add or Edit Employee forms and will not require validation.
                        </p>
                    </CardHeader>
                    <CardContent className="space-y-6">
                        {fieldConfig.map((field) => {
                            const Icon = field.icon;
                            return (
                                <div
                                    key={field.key}
                                    className="flex items-center justify-between p-4 border rounded-lg"
                                >
                                    <div className="flex items-center gap-4">
                                        <div className={`p-2 rounded-full bg-slate-100 ${field.color}`}>
                                            <Icon className="h-5 w-5" />
                                        </div>
                                        <div>
                                            <Label className="text-base font-medium">{field.label}</Label>
                                            <p className="text-sm text-muted-foreground">{field.description}</p>
                                        </div>
                                    </div>
                                    <Switch
                                        checked={isEnabled(field.key)}
                                        onCheckedChange={() => toggleSetting(field.key)}
                                        disabled={updateSetting.isPending}
                                    />
                                </div>
                            );
                        })}

                        <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-sm text-amber-800">
                            <strong>Note:</strong> Changes take effect immediately on all employee forms.
                            When a field is hidden, any existing data for that field will be preserved in the database.
                            These switches are for Salary Section staff; Revolving Funds staff have their own switches below.
                        </div>
                    </CardContent>
                </Card>

                <Card className="max-w-2xl mt-6">
                    <CardHeader>
                        <CardTitle className="text-lg">Field Visibility — Revolving Funds or Other Similar Funds staff</CardTitle>
                        <p className="text-sm text-muted-foreground">
                            For employees whose Employee ID starts with a letter (wages paid by the Accounts / Bill / Students Section).
                            Salary Section staff keep the switches above. The bank account is shown for these staff unless switched off,
                            because their wages are paid into it.
                        </p>
                    </CardHeader>
                    <CardContent className="space-y-6">
                        {fundFieldConfig.map((field) => {
                            const Icon = field.icon;
                            const on = fieldShown(settings, field.field, "R");
                            return (
                                <div key={field.key} className="flex items-center justify-between p-4 border rounded-lg">
                                    <div className="flex items-center gap-4">
                                        <div className={`p-2 rounded-full bg-slate-100 ${field.color}`}>
                                            <Icon className="h-5 w-5" />
                                        </div>
                                        <div>
                                            <Label className="text-base font-medium">{field.label}</Label>
                                            <p className="text-sm text-muted-foreground">{field.description}</p>
                                        </div>
                                    </div>
                                    <Switch
                                        checked={on}
                                        onCheckedChange={(v) => updateSetting.mutate({ key: field.key, value: v ? "true" : "false" })}
                                        disabled={updateSetting.isPending}
                                        aria-label={`${field.label} for Revolving Funds staff`}
                                    />
                                </div>
                            );
                        })}
                    </CardContent>
                </Card>

                <UsefulDownloadsManager />
                <SalaryRegisterManager />
                </SettingsPinGate>
            </div>
        </div>
    );
}
