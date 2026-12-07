import { useQuery } from "@tanstack/react-query";
import { useAdminSection, useIsSectionAssistant } from "@/lib/admin-access";
import { apiRequest } from "@/lib/queryClient";

/** Departments given to a dealing assistant of a fund section (Accounts / Bill / Students). */
export function useMyDepartments(): { isAssistant: boolean; ids: Set<number> | null; loading: boolean } {
  const isAssistant = useIsSectionAssistant();
  const section = useAdminSection();
  const { data, isLoading } = useQuery<{ me?: { isAssistant: boolean; departmentIds: number[] | null } }>({
    queryKey: ["/api/admin/payroll/assistants", section],
    queryFn: async () => (await apiRequest("GET", `/api/admin/payroll/assistants?section=${encodeURIComponent(section)}`)).json(),
    enabled: isAssistant,
  });
  if (!isAssistant) return { isAssistant: false, ids: null, loading: false };
  const list = data?.me?.departmentIds;
  // while loading, an assistant has no departments yet (nothing is allowed)
  return { isAssistant: true, ids: new Set<number>(list || []), loading: isLoading };
}

/** true when the person may touch this department (ids null = not an assistant = all) */
export function canTouchDept(ids: Set<number> | null, deptId: number | string | null | undefined): boolean {
  return ids === null || ids.has(Number(deptId));
}
