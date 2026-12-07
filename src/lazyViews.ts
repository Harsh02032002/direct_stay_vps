import React from 'react';

// Code-split screens. The app is cut into a few big chunks instead of one
// 5 MB file:
//   - each public page (website, hotel booking page, digital menu) and the login page
//   - the whole hotel admin panel (one chunk, see adminViews.ts)
//   - the SuperAdmin hub (one chunk)
// Chunks are preloaded as soon as we know they will be needed, so moving
// between admin pages stays instant.

type AdminViews = typeof import('./adminViews');

const once = <T,>(loader: () => Promise<T>) => {
  let promise: Promise<T> | null = null;
  return () => {
    if (!promise) {
      promise = loader().catch((err) => {
        promise = null; // allow a retry after a network hiccup
        throw err;
      });
    }
    return promise;
  };
};

export const loadAdminViews = once(() => import('./adminViews'));
export const loadSuperAdminHub = once(() => import('./components/SuperAdminHub'));
export const loadLoginView = once(() => import('./components/LoginView'));

const fromAdmin = <K extends keyof AdminViews>(key: K): AdminViews[K] =>
  React.lazy(async () => ({ default: (await loadAdminViews())[key] as React.ComponentType<any> })) as unknown as AdminViews[K];

export const DashboardView = fromAdmin('DashboardView');
export const TodayBookingsView = fromAdmin('TodayBookingsView');
export const RoomManagementView = fromAdmin('RoomManagementView');
export const CalendarBookingView = fromAdmin('CalendarBookingView');
export const ReservationView = fromAdmin('ReservationView');
export const CheckInFormView = fromAdmin('CheckInFormView');
export const InvoiceView = fromAdmin('InvoiceView');
export const ReportsView = fromAdmin('ReportsView');
export const DailyReportView = fromAdmin('DailyReportView');
export const PolicyManager = fromAdmin('PolicyManager');
export const ExpenseView = fromAdmin('ExpenseView');
export const CashHandoverView = fromAdmin('CashHandoverView');
export const StaffManagementView = fromAdmin('StaffManagementView');
export const GuestUserListView = fromAdmin('GuestUserListView');
export const AuditLogsView = fromAdmin('AuditLogsView');
export const OtaManagerView = fromAdmin('OtaManagerView');
export const HotelOwnerView = fromAdmin('HotelOwnerView');
export const ProfileSettingsView = fromAdmin('ProfileSettingsView');
export const InventoryView = fromAdmin('InventoryView');
export const PosView = fromAdmin('PosView');
export const FinanceView = fromAdmin('FinanceView');
export const FrontDeskView = fromAdmin('FrontDeskView');
export const HousekeepingView = fromAdmin('HousekeepingView');
export const IntegratedAdminPmsHub = fromAdmin('IntegratedAdminPmsHub');
export const StandalonePosLayout = fromAdmin('StandalonePosLayout');

export const SuperAdminHub = React.lazy(loadSuperAdminHub);
export const LoginView = React.lazy(loadLoginView);
export const FrontWebsite = React.lazy(() => import('./components/FrontWebsite'));
export const FrontWebsitePrototype = React.lazy(() => import('./components/FrontWebsitePrototype'));
export const HotelPublicBookingPage = React.lazy(() => import('./components/HotelPublicBookingPage'));
export const DigitalMenuView = React.lazy(() => import('./components/DigitalMenuView'));

const whenIdle = (fn: () => void) => {
  if (typeof window === 'undefined') return;
  const ric = (window as any).requestIdleCallback as ((cb: () => void, opts?: { timeout: number }) => void) | undefined;
  if (ric) ric(fn, { timeout: 2000 });
  else window.setTimeout(fn, 300);
};

/** Download the admin panel (and SuperAdmin hub if needed) in the background. */
export const preloadPanels = (opts: { admin?: boolean; superAdmin?: boolean }) => {
  whenIdle(() => {
    if (opts.admin) loadAdminViews().catch(() => {});
    if (opts.superAdmin) loadSuperAdminHub().catch(() => {});
  });
};
