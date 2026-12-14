import {
  Building2,
  LayoutDashboard,
  ShoppingBag,
  Pill,
  Store,
  Package,
  ShoppingCart,
  Truck,
  Users,
  HeartPulse,
  Stethoscope,
  ClipboardPlus,
  Receipt,
  Wallet,
  HandCoins,
  ChartNoAxesCombined,
  UserRoundCog,
  ShieldCheck,
  ScrollText,
  CloudCog,
  Settings2,
  HardDrive,
  type LucideIcon,
} from 'lucide-react';
import type { Permission } from '@medimart/shared';
export type NavigationItem = {
  path: string;
  label: string;
  icon: LucideIcon;
  permission: Permission;
  group: string;
  description: string;
};
export const navigation: NavigationItem[] = [
  {
    path: '/',
    label: 'Dashboard',
    icon: LayoutDashboard,
    permission: 'dashboard.view',
    group: 'Workspace',
    description: 'Your business, at a glance.',
  },
  {
    path: '/pos',
    label: 'Point of Sale',
    icon: ShoppingBag,
    permission: 'pos.access',
    group: 'Workspace',
    description: 'A focused checkout experience for your team.',
  },
  {
    path: '/pharmacy',
    label: 'Pharmacy',
    icon: Pill,
    permission: 'pharmacy.view',
    group: 'Business',
    description: 'A dedicated workspace for your pharmacy.',
  },
  {
    path: '/mini-mart',
    label: 'Mini-Mart',
    icon: Store,
    permission: 'minimart.view',
    group: 'Business',
    description: 'Everyday retail, thoughtfully organized.',
  },
  {
    path: '/inventory',
    label: 'Inventory',
    icon: Package,
    permission: 'inventory.view',
    group: 'Business',
    description: 'A clear view of your stock and storage.',
  },
  {
    path: '/purchases',
    label: 'Purchases',
    icon: ShoppingCart,
    permission: 'purchases.view',
    group: 'Business',
    description: 'Keep purchasing and restocking in one place.',
  },
  {
    path: '/suppliers',
    label: 'Suppliers',
    icon: Truck,
    permission: 'suppliers.view',
    group: 'Business',
    description: 'Build lasting relationships with your suppliers.',
  },
  {
    path: '/customers',
    label: 'Customers',
    icon: Users,
    permission: 'customers.view',
    group: 'Business',
    description: 'Make every customer connection count.',
  },
  {
    path: '/patients',
    label: 'Patients',
    icon: HeartPulse,
    permission: 'patients.view',
    group: 'Healthcare',
    description: 'A secure foundation for patient-centered care.',
  },
  {
    path: '/consultations',
    label: 'Consultations',
    icon: Stethoscope,
    permission: 'consultations.view',
    group: 'Healthcare',
    description: 'An organized space for clinical encounters.',
  },
  {
    path: '/prescriptions',
    label: 'Prescriptions',
    icon: ClipboardPlus,
    permission: 'prescriptions.view',
    group: 'Healthcare',
    description: 'Support safer, more connected prescribing.',
  },
  {
    path: '/dispensing',
    label: 'Dispensing',
    icon: Pill,
    permission: 'prescriptions.dispense',
    group: 'Healthcare',
    description: 'Dispense authorized prescriptions using FEFO stock.',
  },
  {
    path: '/patient-reports',
    label: 'Patient Reports',
    icon: HeartPulse,
    permission: 'patients.reports',
    group: 'Healthcare',
    description: 'Patient and consultation activity.',
  },
  {
    path: '/expenses',
    label: 'Expenses',
    icon: Receipt,
    permission: 'expenses.view',
    group: 'Finance',
    description: 'Keep business spending in perspective.',
  },
  {
    path: '/cash-register',
    label: 'Cash Register',
    icon: Wallet,
    permission: 'cash_register.view',
    group: 'Finance',
    description: 'A dedicated home for your cash operations.',
  },
  {
    path: '/debts',
    label: 'Debts',
    icon: HandCoins,
    permission: 'debts.view',
    group: 'Finance',
    description: 'Bring clarity to outstanding balances.',
  },
  {
    path: '/reports',
    label: 'Reports',
    icon: ChartNoAxesCombined,
    permission: 'reports.view',
    group: 'Finance',
    description: 'Turn your business records into useful insights.',
  },
  {
    path: '/staff',
    label: 'Staff',
    icon: UserRoundCog,
    permission: 'staff.view',
    group: 'Administration',
    description: 'Individual accounts. A more accountable team.',
  },
  {
    path: '/permissions',
    label: 'Permissions',
    icon: ShieldCheck,
    permission: 'permissions.view',
    group: 'Administration',
    description: 'Give each person the access they need.',
  },
  {
    path: '/audit-logs',
    label: 'Audit Logs',
    icon: ScrollText,
    permission: 'audit.view',
    group: 'Administration',
    description: 'A trustworthy record of important actions.',
  },
  {
    path: '/backup-sync',
    label: 'Backup and Sync',
    icon: CloudCog,
    permission: 'sync.view',
    group: 'Administration',
    description: 'A local-first foundation for connected devices.',
  },
  {
    path: '/branches',
    label: 'Branches',
    icon: Building2,
    permission: 'branches.view',
    group: 'Administration',
    description: 'Locations, staff and stock transfers.',
  },
  {
    path: '/hardware',
    label: 'Hardware',
    icon: HardDrive,
    permission: 'hardware.view',
    group: 'Administration',
    description: 'Scanners, printers, extra screens, CCTV and power backup.',
  },
  {
    path: '/settings',
    label: 'Settings',
    icon: Settings2,
    permission: 'settings.view',
    group: 'Administration',
    description: 'Make MediMart your workspace.',
  },
];
export const navigationGroups = [...new Set(navigation.map((item) => item.group))];

/**
 * The accent family for a route, consumed as `mm-theme-<name>` on the app shell and mapped to the
 * `--theme-*` tokens in `theme.css`. Colours are fixed per module so the banner, tabs, sidebar
 * highlight, dock, charts and headings of a screen always agree.
 *
 * Finance screens are matched before `/inventory` because purchases and suppliers are reachable
 * both alone and through the inventory workspace — one screen, one colour, whichever door opens it.
 */
export function themeForPath(pathname: string): string {
  if (pathname === '/') return 'dashboard';
  if (pathname.startsWith('/pos')) return 'orange';
  if (pathname.startsWith('/pharmacy')) return 'green';
  if (pathname.startsWith('/mini-mart')) return 'amber';
  if (/^\/(patients|consultations|prescriptions|dispensing|patient-reports)(\/|$)/.test(pathname))
    return 'rose';
  if (pathname.startsWith('/customers')) return 'teal';
  if (pathname.startsWith('/backup-sync')) return 'cyan';
  if (pathname.startsWith('/reports')) return 'indigo';
  if (/^\/(expenses|cash-register|debts|purchases|suppliers|supplier)/.test(pathname))
    return 'emerald';
  if (/^\/inventory\/(purchases|suppliers|supplier)/.test(pathname)) return 'emerald';
  if (pathname.startsWith('/inventory')) return 'purple';
  return 'navy';
}
