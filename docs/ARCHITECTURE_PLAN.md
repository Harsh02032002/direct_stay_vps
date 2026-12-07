# DirectStay — Target Architecture & Migration Plan

Goal: stop the "fix one place, it breaks / stays stale somewhere else" cycle and the slowness, by separating
frontend and backend and splitting the code into small, single-purpose files — **without a risky big-bang
rewrite**. Every phase below ships on its own, keeps all URLs and data, and can be reverted.

---

## 1. Why the current structure causes repeat bugs and slowness

| Problem (today) | Effect seen by users |
|---|---|
| `server.ts` is ~15,000 lines: 124 routes (`/api/ota` 18, `/api/email` 13, `/api/finance` 10, `/api/billing` 9, `/api/auth` 9 …), cron jobs, email, SSE, migrations, all in one file | Any change risks unrelated routes; merges conflict; nobody can see the impact of an edit |
| `App.tsx` (~5,700 lines, ~90 `useState`) holds every collection and passes ~300 props to `IntegratedAdminPmsHub.tsx` (~7,900 lines) | Data is copied into many local states / snapshots → screens go stale until logout (food bill drawer bug) |
| Tenant lists (`bookings`, `checkins`, `posOrders` …) are re-filtered into **new arrays on every render** of `App.tsx` | The Hub re-runs `buildStayBill` for every booking on every render → UI feels slow |
| Two copies of the same screen (`components/*View.tsx` vs `pms-integrated/modules/*Module.tsx`); 4 pairs are both live (Invoices, Reports, Inventory, Today's Bookings) | A fix lands in one copy, the other keeps the old bug |
| Giant screens with all sub-menus inside one file (`FinanceModule` ~15 tabs, `PosModule` ~18, `FrontDeskView` ~16) | Editing one tab can break another; whole file re-renders |
| All data of all hotels in ONE MongoDB document (`FULL_PMS_BACKUP`, ~6.5 MB, 16 MB hard limit) | Slow cold start (~45 s), big uploads, revision conflicts (409), global write lock |
| Business rules (billing, GST, folio) live in `src/utils/*` and are used by **both** browser and server, mixed with UI helpers | Unclear which side is the source of truth; totals computed twice and drift |
| No CI: tests in `scripts/` never run automatically | Regressions reach production |

---

## 2. Target structure

One repo, three parts (npm workspaces). Same tech (React + Vite, Express, MongoDB) — only the layout changes.

```
direct_stay_vps/
├─ apps/
│  ├─ web/                         # FRONTEND — React + Vite, built to static files
│  │  └─ src/
│  │     ├─ main.tsx
│  │     ├─ app/                   # shell only: router, layout, sidebar, auth guard, providers
│  │     │  ├─ router.tsx          # one route per screen (/admin/front-desk/check-in …)
│  │     │  ├─ Layout.tsx  Sidebar.tsx  TopBar.tsx
│  │     ├─ data/                  # ONE place for server data (no copies in components)
│  │     │  ├─ apiClient.ts        # fetch + auth headers + errors
│  │     │  ├─ queries/            # useBookings(), useStay(id), usePosOrders() … (React Query)
│  │     │  └─ liveSync.ts         # SSE → invalidate queries (already exists: utils/liveStateSync.ts)
│  │     ├─ features/              # one folder per business area; one file per screen/tab
│  │     │  ├─ dashboard/          DashboardPage.tsx, RoomRack.tsx, RoomCard.tsx, KpiCards.tsx
│  │     │  ├─ front-desk/         ReservationListPage.tsx, CheckInPage.tsx (+ form sections),
│  │     │  │                      StayDrawer.tsx, CheckoutDialog.tsx, guest-id/IdPhotoUpload.tsx
│  │     │  ├─ guests/             GuestListPage.tsx, GuestProfileDrawer.tsx
│  │     │  ├─ pos/                PosTerminalPage.tsx, Cart.tsx, RoomServicePicker.tsx, KdsPage.tsx,
│  │     │  │                      OrderHistoryPage.tsx, MenuPage.tsx, TablesPage.tsx
│  │     │  ├─ billing/            InvoiceListPage.tsx, InvoicePreview.tsx, PaymentDialog.tsx
│  │     │  ├─ finance/            FinanceDashboard.tsx, IncomeTab.tsx, ExpensesTab.tsx, PettyCashTab.tsx,
│  │     │  │                      CashBankTab.tsx, VouchersTab.tsx, VendorsTab.tsx, DailyClosingTab.tsx …
│  │     │  ├─ reports/            ReportsHome.tsx, CollectionReport.tsx, … (one file per report)
│  │     │  ├─ housekeeping/  rooms/  inventory/  ota/  staff/  audit-logs/  settings/
│  │     │  ├─ owner/              (Hotel Owner portal)
│  │     │  ├─ superadmin/         (SaaS console)
│  │     │  └─ public-site/        (marketing site + public booking page)
│  │     └─ shared/                # UI kit + helpers with NO business rules
│  │        ├─ ui/  Button, Modal, Drawer, DateInput, TimePicker12h, Table …
│  │        └─ lib/ formatters.ts, dates.ts, toast.ts
│  │
│  └─ api/                         # BACKEND — Express, its own PM2 process
│     └─ src/
│        ├─ index.ts               # bootstrap only (~100 lines): config, db, middleware, mount routers
│        ├─ config/                env.ts (validated), constants
│        ├─ middleware/            auth.ts, tenant.ts, rateLimit.ts, errors.ts, requestLog.ts
│        ├─ db/                    mongo.ts (client), indexes.ts
│        ├─ modules/               # one folder per area: routes → service → repository
│        │  ├─ auth/               auth.routes.ts, auth.service.ts, sessions.repo.ts
│        │  ├─ stays/              (check-in, checkout, revise, undo)  stays.routes.ts, stays.service.ts
│        │  ├─ bookings/  rooms/  guests/  pos/  billing/  payments/  invoices/
│        │  ├─ finance/  reports/  audit-logs/  media/  notifications/  email/  ota/
│        │  ├─ hotels/  subscriptions/  superadmin/  public/
│        ├─ jobs/                  dailySalesEmail.ts, subscriptionAlerts.ts, backup.ts
│        ├─ realtime/              sse.ts (state_changed / notification events)
│        └─ migrations/            one file per data migration (snapshot first, copy, verify)
│
├─ packages/
│  └─ shared/                      # code used by BOTH web and api — pure functions, no React, no Mongo
│     └─ src/
│        ├─ types/                 Booking, Stay, PosOrder, Invoice, Payment … (single definition)
│        ├─ billing/               billCalculator, stayBilling, folio, gst, invoiceNumbering
│        ├─ validation/            idValidation (Aadhaar/PAN/…), gstin
│        └─ dates/                 reportingDates, stayTime
│
├─ scripts/                        backup-state.ts, restore-state.ts, one-off tools
├─ tests/                          unit (packages/shared, api services) + e2e (Playwright)
└─ docs/
```

### Rules that keep it clean
1. **One copy of each screen.** No `*View` + `*Module` pairs. A sidebar entry maps to exactly one page file.
2. **One file per screen / tab / dialog**, target < 400 lines. A tab never edits another tab's state.
3. **Server data lives only in `apps/web/src/data`** (React Query cache). Components read it with hooks
   (`useStay(id)`) — never keep a copied booking in `useState`. This removes the "only after logout" class of bugs.
4. **Money is computed in one place** (`packages/shared/billing`), and the API is the authority for saved totals.
5. **API layers:** `routes` (HTTP + validation) → `service` (business rules) → `repository` (MongoDB). Routes never
   touch MongoDB directly.
6. **Every write returns the changed records** in one standard shape `{ revision, changes: { bookings: [...], ... } }`,
   so the frontend never has to guess field names (the food-bill `booking` vs `bookings` bug).

---

## 3. Data model target (the real fix for slowness)

Today: everything in `pms_app_state.FULL_PMS_BACKUP` (+ mirrored copies in per-collection tables).
Target: **per-collection documents are the source of truth**, each with `hotelId` and indexes:

`hotels, rooms, bookings, stays (checkins), pos_orders, invoices, payment_ledger, expenses, audit_logs,
custom_guests, media_blobs, …` — index `{ hotelId: 1, <date or status>: 1 }`.

Effects: no 6.5 MB load on restart, writes touch one record (no global lock / 409 storms), no 16 MB limit,
queries load one hotel's data instead of all hotels. Already done: audit logs, media, custom guests.

Also: move the Atlas cluster to the VPS region (Frankfurt) — ping 140 ms → ~5 ms.

---

## 4. Migration plan (small phases, each shippable and revertible)

Each phase: own branch → `tsc` + tests + build → test on `hotel_local` → backup → deploy off-hours.

| # | Phase | What changes | Done when |
|---|---|---|---|
| 0 | **Safety net** | `npm test` runs the `scripts/*.test.ts`; GitHub Actions runs `tsc` + tests + build on every push; staging copy with `hotel_local` | A broken build/test blocks merging |
| 1 | **Delete dead code** | Remove unreachable duplicates (FrontWebsite, FrontDeskModule, PosView + components/pos, FinanceView, ExpenseView, HousekeepingView, OtaManagerView, DashboardView, RoomManagementModule, StaffModule, orphaned modules). Keep AuditLogsModule & ReportsHub (live). | Every sidebar screen looks identical before/after |
| 2 | **Shared package** | Move types + billing/validation/date utils to `packages/shared`; both sides import from there | Server & web build from the same billing code |
| 3 | **Split the API** | Move route groups out of `server.ts` into `apps/api/src/modules/*` one group per PR (start with `audit-logs`, `media`, `custom-guests` — already isolated — then `pos`, `billing/stays`, `payments`, `finance`, `reports`, `ota`, `email`, `auth`). URLs unchanged. | `server.ts` → `apps/api/src/index.ts` < 200 lines |
| 4 | **Separate deploy** | `apps/web` builds to static files served by Apache/nginx (cached); `apps/api` runs alone under PM2; Apache proxies `/api` (with SSE buffering off) | Restarting the API no longer touches the frontend, and vice versa |
| 5 | **Frontend data layer** | Add React Query + router; replace App.tsx's 90 states with `data/queries`; screens read by id (fixes stale drawers/popups everywhere) | `App.tsx` < 300 lines; no booking copies in state |
| 6 | **Split big screens** | Hub → feature pages; FinanceModule / PosModule / FrontDeskView / CheckInFormView → one file per tab/section | No file > ~800 lines |
| 7 | **Unify live duplicate pairs** | Invoices, Reports, Inventory, Today's Bookings → one implementation each | Each feature has exactly one page |
| 8 | **Per-collection storage** | Switch reads/writes of bookings, stays, pos_orders, invoices, payments to their collections (migration with snapshot + verify); `FULL_PMS_BACKUP` becomes a legacy snapshot only | Cold start < 5 s; check-in < 1 s; no 409s |

Order matters: 0 → 1 → 2 → 3/4 → 5 → 6/7 → 8. Phases 3 and 5–6 can run in parallel by different people because
they touch different folders.

---

## 5. What not to do
- No full rewrite from scratch — the current app holds many business rules (GST, folio, undo checkout,
  back-dated entries) that are only written down in code and tests.
- No mixing refactor and behaviour change in one commit: "move code" commits change nothing else.
- No production DB scripts without a fresh backup (`scripts/backup-state.ts`) and a snapshot.
- No phase deployed during busy hours.
