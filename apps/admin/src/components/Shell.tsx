import {
  Banknote,
  Bike,
  ChartSpline,
  CircleDollarSign,
  FileCheck,
  Headphones,
  LogOut,
  Map,
  Menu,
  PackageSearch,
  Radar,
  Shield,
  Users,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useState, type PropsWithChildren } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { staffRoleLabel } from '../lib/labels';
import { useAdminSession } from '../state/adminSession';

type NavItem = { to: string; label: string; icon: LucideIcon };

/**
 * Grouped by the job the operator is doing, so the eleven screens read as four
 * short lists rather than one long one. Labels match each page's heading.
 */
export const NAV_GROUPS: { title: string; items: NavItem[] }[] = [
  {
    title: 'Operations',
    items: [
      { to: '/', label: 'Overview', icon: ChartSpline },
      { to: '/live', label: 'Live map', icon: Radar },
      { to: '/deliveries', label: 'Deliveries', icon: PackageSearch },
    ],
  },
  {
    title: 'People',
    items: [
      { to: '/riders', label: 'Riders & drivers', icon: Bike },
      { to: '/users', label: 'Users', icon: Users },
      { to: '/documents', label: 'Documents', icon: FileCheck },
    ],
  },
  {
    title: 'Money',
    items: [
      { to: '/payouts', label: 'Payouts', icon: Banknote },
      { to: '/pricing', label: 'Pricing', icon: CircleDollarSign },
    ],
  },
  {
    title: 'Care & safety',
    items: [
      { to: '/support', label: 'Support', icon: Headphones },
      { to: '/safety', label: 'Safety', icon: Shield },
      { to: '/zones', label: 'Service zones', icon: Map },
    ],
  },
];

const ALL_ITEMS = NAV_GROUPS.flatMap((group) => group.items);

function pageTitle(pathname: string) {
  const match = ALL_ITEMS.find((item) =>
    item.to === '/' ? pathname === '/' : pathname.startsWith(item.to)
  );
  return match?.label ?? 'Overview';
}

export function Shell({ children }: PropsWithChildren) {
  const { user, logout } = useAdminSession();
  const location = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const title = pageTitle(location.pathname);

  // Name the browser tab after the page, and close the phone menu on navigation.
  useEffect(() => {
    document.title = `${title} · Benbax Admin`;
    setMenuOpen(false);
  }, [location.pathname, title]);

  // Escape closes the phone menu, as any overlay should.
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menuOpen]);

  return (
    <div className={`shell${menuOpen ? ' menu-open' : ''}`}>
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      <aside className="sidebar" aria-label="Main navigation">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            B
          </div>
          <div>
            <strong>Benbax</strong>
            <span>Operations</span>
          </div>
          <button
            type="button"
            className="icon-button menu-close"
            aria-label="Close menu"
            onClick={() => setMenuOpen(false)}
          >
            <X size={18} />
          </button>
        </div>
        <nav>
          {NAV_GROUPS.map((group) => (
            <div className="nav-group" key={group.title}>
              <span className="nav-group-title">{group.title}</span>
              {group.items.map((item) => {
                const Icon = item.icon;
                return (
                  <NavLink key={item.to} to={item.to} end={item.to === '/'}>
                    <Icon size={18} aria-hidden="true" />
                    <span>{item.label}</span>
                  </NavLink>
                );
              })}
            </div>
          ))}
        </nav>
        <div className="sidebar-footer">
          <div className="account-summary">
            <strong title={user?.name}>{user?.name ?? 'Staff member'}</strong>
            <span>{user ? staffRoleLabel(user) : 'Staff'}</span>
          </div>
          <button className="secondary-button sign-out" type="button" onClick={() => void logout()}>
            <LogOut size={16} aria-hidden="true" />
            Sign out
          </button>
        </div>
      </aside>
      <div className="menu-scrim" aria-hidden="true" onClick={() => setMenuOpen(false)} />
      <main className="main" id="main-content" tabIndex={-1}>
        <header className="topbar">
          <button
            type="button"
            className="icon-button menu-toggle"
            aria-label="Open menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen(true)}
          >
            <Menu size={18} />
          </button>
          <div className="topbar-brand">
            <div className="brand-mark" aria-hidden="true">
              B
            </div>
            <strong>Benbax Admin</strong>
          </div>
        </header>
        {children}
      </main>
    </div>
  );
}
