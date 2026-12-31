"use client";
import RoleSelect from "./RoleSelect";
import CompanySelect from "./CompanySelect";
import { ALL_ROLE_OPTIONS, BROAD_COMPANY_OPTIONS } from "@/utils/domainClassifier";
import type { ThemeMode } from "@/utils/theme";

export type Targets = { roles: string[]; companies: string[] };
export const ready = (v: Targets) => [v.roles,v.companies].every(list =>
    list.length > 0 && list.length <= 3 && list.every(x => x.trim() && x.length <= 100));

export default function AssessmentTargets({value, onChange, theme}: {
    value: Targets; onChange: (next: Targets) => void; theme: ThemeMode;
}) {
    const option = (label: string) => ({value: label, label});
    return <div className="relative z-30 mb-5 grid gap-4 sm:grid-cols-2">
        <div className="relative z-20 min-w-0">
            <p className="mb-2 text-sm font-semibold">Preferred job role *</p>
            <RoleSelect theme={theme} options={ALL_ROLE_OPTIONS} maxLimit={3}
                placeholder="Search or add a role" defaultValue={value.roles.map(option)}
                onChange={roles => onChange({...value, roles})}/>
        </div>
        <div className="relative z-10 min-w-0">
            <p className="mb-2 text-sm font-semibold">Preferred company *</p>
            <CompanySelect theme={theme} options={BROAD_COMPANY_OPTIONS} maxLimit={3}
                placeholder="Search or add a company" defaultValue={value.companies.map(option)}
                onChange={companies => onChange({...value, companies})}/>
        </div>
        <p className="text-xs sm:col-span-2">Choose 1–3 of each. Press Enter to add a custom entry (up to 100 characters).</p>
    </div>;
}
