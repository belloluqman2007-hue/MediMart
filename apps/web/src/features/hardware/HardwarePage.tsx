import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { Barcode, Cctv, Monitor, Printer, ShieldCheck } from 'lucide-react';
import { hasPermission, type Permission } from '@medimart/shared';
import { useApp } from '../../lib/context';

const sections: Array<{
  to: string;
  label: string;
  icon: typeof Barcode;
  permission: Permission;
}> = [
  {
    to: '/hardware/barcodes',
    label: 'Barcodes & labels',
    icon: Barcode,
    permission: 'hardware.view',
  },
  {
    to: '/hardware/printers',
    label: 'Receipt printers',
    icon: Printer,
    permission: 'hardware.view',
  },
  {
    to: '/hardware/workstations',
    label: 'Multiple monitors',
    icon: Monitor,
    permission: 'hardware.view',
  },
  { to: '/hardware/cctv', label: 'CCTV linkage', icon: Cctv, permission: 'cctv.view' },
  { to: '/hardware/power', label: 'Power backup', icon: ShieldCheck, permission: 'power.view' },
];

/**
 * The hardware workspace. One page with tabs, matching how inventory and POS are organised, so the
 * existing navigation conventions are kept rather than replaced.
 */
export function HardwarePage() {
  const { user } = useApp();
  const location = useLocation();
  const visible = sections.filter(
    (section) => !user || hasPermission(user.permissions, section.permission),
  );
  const current = sections.find((section) => location.pathname.startsWith(section.to));

  return (
    <div className="inventory-workspace hardware-workspace">
      {/*
        The workspace heading stays in the page that owns each section (see each panel), because each
        one needs its own title, description and actions. This layout only supplies the tabs, matching
        how the inventory workspace is composed elsewhere in the application.
      */}
      <div className="hardware-workspace-intro">
        <h1>Connected hardware</h1>
        <p>
          Barcode scanners, receipt printers, extra monitors, the shop&rsquo;s CCTV recorder, and
          power protection — configured once, used everywhere.
        </p>
      </div>
      <nav className="inventory-tabs no-print" aria-label="Hardware sections">
        {visible.map((section) => (
          <NavLink
            key={section.to}
            to={section.to}
            className={({ isActive }) => `inventory-tab ${isActive ? 'active' : ''}`}
          >
            <section.icon size={16} strokeWidth={1.8} />
            <span>{section.label}</span>
          </NavLink>
        ))}
      </nav>
      <p className="small muted hardware-tab-note">
        {current
          ? `${current.label}: every screen here reads and writes the same shop database.`
          : 'Choose a hardware area above.'}
      </p>
      <Outlet />
    </div>
  );
}
