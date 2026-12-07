// Every screen used inside the logged-in hotel panel, bundled together as ONE
// lazily loaded chunk. Public website visitors never download this code; staff
// get it right after login (see preloadAdminViews in lazyViews.ts), and because
// it is a single chunk, switching between admin pages never waits on a loader.
export { default as DashboardView } from './components/DashboardView';
export { default as TodayBookingsView } from './components/TodayBookingsView';
export { default as RoomManagementView } from './components/RoomManagementView';
export { default as CalendarBookingView } from './components/CalendarBookingView';
export { default as ReservationView } from './components/ReservationView';
export { default as CheckInFormView } from './components/CheckInFormView';
export { default as InvoiceView } from './components/InvoiceView';
export { default as ReportsView } from './components/ReportsView';
export { default as DailyReportView } from './components/DailyReportView';
export { default as PolicyManager } from './components/PolicyManager';
export { default as ExpenseView } from './components/ExpenseView';
export { default as CashHandoverView } from './components/CashHandoverView';
export { default as StaffManagementView } from './components/StaffManagementView';
export { default as GuestUserListView } from './components/GuestUserListView';
export { default as AuditLogsView } from './components/AuditLogsView';
export { default as OtaManagerView } from './components/OtaManagerView';
export { default as HotelOwnerView } from './components/HotelOwnerView';
export { default as ProfileSettingsView } from './components/ProfileSettingsView';
export { default as InventoryView } from './components/InventoryView';
export { default as PosView } from './components/PosView';
export { default as FinanceView } from './components/FinanceView';
export { default as FrontDeskView } from './components/FrontDeskView';
export { HousekeepingView } from './components/HousekeepingView';
export { default as IntegratedAdminPmsHub } from './pms-integrated/IntegratedAdminPmsHub';
export { StandalonePosLayout } from './pms-integrated/components/StandalonePosLayout';
