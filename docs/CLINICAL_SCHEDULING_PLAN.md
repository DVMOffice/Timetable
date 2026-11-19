# Clinical Scheduling Tool: Implementation Plan

**Goal:** add a **Lab Scheduling screen** to the UCVM Timetable app. It replaces the Spy Hill lab spreadsheet and the Year 1–3 lab workbooks. It's a back-end screen that only Melanie Frank uses. Everyone else keeps seeing labs in the timetable exactly as today.

**It is the same schedule as the timetable, not a second one.** The lab sessions on this screen are **the same database rows** the timetable already shows. The screen adds what the timetable doesn't store: technicians, interns, spaces, animals and resources, hours, group rotations, colours and weekly events. Change a lab's time or topic here and the timetable shows it immediately, because it's the same row.

**Sources:**
- `Requirements - Clinical Scheduling Web Tool.docx`
- `Spy Hill Lab Schedule - 2026-2027 - Test Version.xlsx`: **the master plan.** It is the single source of truth.
- `Year 1 Labs - 2026-27- Test Version.xlsx`, `Year 2 Labs - …`, `Year 3 Labs - …`: **derived from the master.** They break each lab down by time block and student group for one year's students.

**Key principle:** the tool replaces the master. The year workbooks become **views and exports generated from it**, not separate files that someone keeps in sync by hand.

**What's in the database today** (staging, checked 2026-11-19):
- The timetable has **1,975 sessions**. **626 of them are lab rows** imported earlier from the **year workbook sheets**; their `lab_group_id` is named after the sheet (`505Schedule…`, `Year1Friday206-217…`, `SickAnimals315…`).
- Each lab row is **one station × one group/time column**. For example, 505 on 2027-01-22 has a row "Sx Weeks · group A · 08:30–11:45 · CSB Wards".
- Instructors are stored as text on each row.
- The Spy Hill master itself, with technicians, interns, animals and spaces, is **not in the database yet**.

**Where:** `staging-branch` and the staging Supabase project first. Production only after sign-off.

## Implementation status (2026-11-19)

| Piece | Status | Files |
|---|---|---|
| Database: linked tables, Melanie-only access, change history, shared timetable rows, conflicts view | Built and tested locally; **not yet run on staging** | `supabase/migrations/20261119000000_lab_scheduling.sql` |
| Import: Spy Hill master + year workbooks + staff list; dry-run report; link-only apply | Built and tested; dry run done against staging (read-only) | `scripts/import-lab-schedule.mjs`, `scripts/lab-import-lib.mjs`, `scripts/lab-import-apply.mjs` |
| Lab Scheduling screen: sheet-style master, Courses & Coordinators, Year 1/2/3 tabs, Not yet linked, Conflicts, History, editor | Built and tested in a simulated browser | `lab-scheduling.html/.css/.js` |
| Timetable entry point (button for Melanie; "Clinical Scheduler" chooser for the admin) | Built | `lab-link.js`, one line in `index.html` and `supabase-compat.js` |
| `.xlsx` export in the sheet's layout | Not started (Phase 1d) | — |
| Animal-use rules | Not started (Phase 2) | — |

Dry-run results: 394 labs in the master. 292 of them link to 554 of the timetable's 626 lab rows; the other 102 are mostly calendar notes (holidays, exams, "Lab Intro"). 128 people, 47 spaces, 25 resources, 257 students in 5 group sheets. 100 cells kept exactly as written. 169 places where the master and the timetable disagree (time or topic), listed for Melanie.

---

## 1. What the spreadsheets contain today

| Workbook / sheet | What it holds | Where it goes in the tool |
|---|---|---|
| **Spy Hill → Lab Schedule** (master; 36 weeks, Aug 24 2026 – Apr 26 2027) | One row block per week. Each weekday has the columns Date · Course · Lab · Time · Instructor · Tech (Intern) · Space · Animals/Resources · Hours. Column B holds "Other Weekly Events". | **The source of truth for every session:** date, time, course, topic, instructors, technicians, interns, spaces, animals and resources, hours, weekly events |
| **Spy Hill → Courses and Coordinators** | 24 courses with coordinators (VTMD 200–430, VETM 505) | Course list. Also fills the missing "who is the CC" mapping from the swap review |
| **Year 1 → Block Week 200, Tuesday/Wednesday/Friday sheets** (derived) | The master's labs re-laid out per year: time blocks × student groups (for example, Groups AB at 8:30, CD at 9:45) | **Not a second source.** The tool generates this layout from the master. At import, only the group-to-block assignment is taken, and only where the master lacks it (the master lists the times but not which group goes when) |
| **Year 2 → 304, 315–319, 308, 313 sheets** (derived) | Same pattern for Year 2, with notes ("Sim/Cadaver only", "Live Cows") | Same as above. Notes also come over where the master doesn't have them |
| **Year 3 → 505 Schedule** (derived) | Same pattern, 3 groups | Same as above |
| **Group sheets** (5 Groups of 20, 6 Groups of 17, 4 Groups, 3/2 Groups, Student Groups A–Z) | Which student is in which group | Group definitions and members, shown as in the sheets (restricted, see Privacy) |
| **Student list / Class List** | Names and emails | Imported and shown as in the sheets (restricted, see Privacy) |
| **Assessment 3 Groups / Assessments 2 Groups** | Assessment marks | **Never imported.** Out of scope |

Every sheet in every workbook is mapped one by one in **Appendix A**.

**What the import has to handle** (the existing timetable import ran into the same problems):
- **Merged cells.** The Spy Hill sheet has about 2,200.
- **Several time blocks in one cell**, for example `8:30-9:15 / 9:45-10:30 / 11:00-11:45`.
- **Primary and secondary instructors in one cell**, for example `Olchowy (Dias, Camargo)`.
- **Interns written in green inside the Tech cell**, for example `Kate/Jolinda (Alex Rivera)`. 98 cells mix text colours, so the importer must read the formatting, not just the text.
- **Red and blue text, and about 10 fill colours.** **Decision: reproduce them as-is.** The tool keeps each colour exactly as in the sheet and shows it the same way, without assigning a meaning. Colours belong to the item they're on (see Section 3, "Colours"), so a coloured technician name keeps its colour wherever that assignment is shown.
- **Days that hold a different year's labs**, such as the "1st Year Tuesday Morning" and "2nd Year Thursday" columns.

---

## 2. Who can do what

**Two places, two audiences** (confirmed):
- **Front end: the timetable, unchanged.** Labs keep appearing exactly as they do today: course-coloured tiles in the calendar, several labs stacked in one tile, with course, type, topic and instructors. Everyone who sees the timetable today still sees it.
- **Back end: the Lab Scheduling screen.** The sheet-style screen with technicians, interns, spaces, animals, hours, groups and students. **Only Melanie** opens and edits it.

| Person | Lab Scheduling screen (back end) | Timetable (front end) |
|---|---|---|
| **Melanie Frank** (`melanie.frank@ucalgary.ca`), Clinical Scheduler | **Only person** who can open and edit it: labs, staff, spaces, resources, colours, hours, groups, students, imports | As today (DVM Program Office role) |
| **Admin** (`dvmprogram@ucalgary.ca`) | No access. Chooses who the Clinical Scheduler is. Not a backup editor | **Keeps full edit access, labs included**, exactly as today |
| **Approvers and requesters** (ADFAD, DVM Office, ADC, CC, Instructor) | No access | As today, including change requests and swaps on labs |
| **Everyone else** (students, public) | No access | As today: views the timetable, labs included |

**How "only one person" is enforced:**
- **The Clinical Scheduler is a separate setting, not a role.** Melanie is on the staff list as **DVM Program Office**, and an account has only one role. Making "Clinical Scheduler" a role would remove her DVM Office approver access. So her account keeps its normal role, and a single-row table, `clinical_editor`, names the one account allowed to edit the clinical schedule.
- **How she logs in:** with the existing **Sign In** button and her normal account. She needs to be on the authorized list (she is in `Staff_Faculty_List_for_Swap.csv`) and to have signed up once. There's no separate login. When she's signed in, the Lab Scheduling screen shows its edit controls.
- **Only one person at a time:** the table can hold only one row. The admin changes who it is from the admin bar (**🩺 Clinical Scheduler**), and every change is recorded in the audit log.
- **Every write is checked by the database** (row-level security compares the signed-in email with `clinical_editor`), not just by hiding buttons. Even with the page code edited by hand, nobody else can save changes.

---

## 3. Data model: one fact, one place, everything linked

**This is the reason for moving to a structured database.** Every table is linked by foreign keys. Every fact (a person, a room, a resource, a course, a session) is stored **exactly once**. Everything else **points to it** instead of holding its own copy. A change made in the main record therefore shows up everywhere that record is used, with no second place to update.

Design rules:
1. **No copied text.** A session never stores an instructor's or technician's name, a room name or a course name as text. It stores the **ID** of that person, room or course. The name is looked up when displayed.
2. **No stored copies of other views.** The Year 1/2/3 views, the weekly resource summary, the conflict list and the exports are **database views and queries** over the main tables. They are generated each time they're opened, so they can never be out of date.
3. **Links can't break.** Foreign keys stop anyone from deleting something still in use. For example, a technician assigned to future sessions can't be deleted; they're marked inactive instead. Removing a session automatically removes its own blocks and assignments.
4. **One editor, recorded changes.** Only the Clinical Scheduler writes the lab details. The shared timetable fields can also be changed by the admin and by approved requests, as today. A trigger records every change and who made it.

### Linking to the timetable: shared rows, not copies

The timetable's existing `sessions` table stays the **single home of every scheduled time slot**, lab or not. The lab screen doesn't create a second set of sessions. It **groups and extends** the timetable rows:

```
clinical_sessions (one per lab in the Spy Hill master, e.g. "Bovine Hndlg/Rstrnt Basics, Fri Aug 28")
   │  holds: course FK, topic, notes, hours, colours; plus staff / spaces / resources (below)
   │
   └── time blocks  = the timetable's own `sessions` rows (one per time block × group)
          sessions.clinical_session_id  FK → clinical_sessions   (new column on the existing table)
          start/end time, date, group, topic   ← the same columns the timetable already reads
```

- **A time block is a timetable row.** Editing a block's time, date, group or room on the lab screen edits that `sessions` row, so the timetable (and its live updates) shows the change at once.
- **The extra details hang off the clinical session** (technicians, interns, spaces, animals, resources, colours). The timetable doesn't need them, so it's unaffected.
- **Instructor names stay readable by the existing timetable code.** Instructors are stored once, in `session_staff` → `people`. A database trigger keeps each linked row's existing text columns (`primary_instructor`, `secondary_instructor`) filled from them. The current timetable code works unchanged, and nobody types a name twice.
- **Existing lab rows are reused, not duplicated.** At import, each Spy Hill lab is matched to its existing timetable rows (by date, course, topic and time) and linked to them. Spy Hill labs with no timetable rows yet get new rows. Timetable lab rows with no Spy Hill match are listed in the report for Melanie to decide.
- **Who can change linked rows:**
  - **Timetable fields** (date, time, topic, room, group, instructors) can be changed by **Melanie** on the lab screen, and by the **admin** and **approved change requests** in the timetable, exactly as today.
  - Because both edit the **same row**, an admin edit or an approved swap shows up on Melanie's lab screen immediately. It's recorded in the change history with who made it.
  - **The extra details** (technicians, interns, spaces, animals and resources, hours, colours, groups, students) are on the lab screen only, and **only Melanie** can change them. Row-level security enforces this.
- **Instructors edited in the timetable:** if the admin or an approved request changes a linked lab's instructor text, the lab screen links the names to `people` automatically when they match. If they don't match, it flags the lab for Melanie to confirm. Instructors are never silently out of step between the two screens.
- **Labs added or deleted in the timetable:**
  - A new lab the admin adds in the timetable appears on the lab screen under **"Not yet linked"**, for Melanie to attach to a lab or create a new one.
  - Deleting a lab row in the timetable removes that time block from its lab, and the history records it.
- Rows **not** linked to a lab (lectures, exams, events) are untouched by all of this.

This replaces the old Phase 3 ("feed the timetable later"). Lab scheduling and the timetable share data **from the first release**.

### Tables and how they link

```
── Reference tables (the "main" records, each edited in one place) ───────────
people              id PK, name, short_name ("Olchowy"), kind (faculty|technician|intern|external),
                    email, active
courses             code PK ("VTMD 304"), name, year, semester
course_coordinators course_code FK→courses, person_id FK→people           PK(course_code, person_id)
spaces              id PK, name ("Bovine", "SA Sx", "160G"), capacity, notes
resources           id PK, name ("Cows", "Simulators"), category (animal|simulator|cadaver|equipment),
                    species, quantity_available
cohorts             id PK, class_of (2030), year_level (1|2|3), class_size, mailing_list
students            id PK, cohort_id FK→cohorts, first_name, last_name, email     (restricted access)
group_sets          id PK, cohort_id FK→cohorts, name ("6 groups", "5 colour groups")
student_groups      id PK, group_set_id FK→group_sets, label ("A", "Orange", "Group 1"),
                    time_pattern ("8:30-10:30 & 11:00-1:00", as on the 505 group sheet)
student_group_members student_id FK→students, student_group_id FK→student_groups   (restricted access)
academic_weeks      week_start PK, semester, week_no
week_events         id PK, week_start FK→academic_weeks, text        ← "Other Weekly Events"

── The schedule (each row points at the reference tables above) ──────────────
clinical_sessions   id PK, date, week_start FK→academic_weeks, course_code FK→courses,
                    topic, notes, special_requirements, hours, status (draft|confirmed)
sessions            (EXISTING timetable table) + new column clinical_session_id FK→clinical_sessions
                    ← each linked row IS a time block: date, start/end time, group, room
block_groups        timetable_session_id FK→sessions, student_group_id FK→student_groups
session_staff       session_id FK→clinical_sessions, person_id FK→people,
                    role (primary|secondary|lead_tech|tech|intern)
session_spaces      session_id FK→clinical_sessions, space_id FK→spaces
session_resources   session_id FK→clinical_sessions, resource_id FK→resources, quantity, note

── Derived (views: computed, never stored) ───────────────────────────────────
v_week_schedule       master week grid: sessions + names of staff, spaces, resources
v_year_schedule       Year 1/2/3 time-block × group grids (replaces the year workbooks)
v_resource_demand     animals/resources needed per day and week
v_conflicts           overlapping spaces, staff and resources; missing assignments
v_person_schedule     everything one instructor or technician is assigned to

── Access ────────────────────────────────────────────────────────────────────
clinical_editor     singleton (only one row allowed), email → the one account that may edit
                    (Melanie Frank). Changed only by the admin.

── History and rules ─────────────────────────────────────────────────────────
clinical_changes    who, when, table, row id, before, after   ← trigger on every table above
animal_rules        (Phase 2) resource_id FK→resources, rule, value, severity (warning|block), protocol_ref
```

**What happens on delete** (enforced by the database):

| When you delete… | Rule | Effect |
|---|---|---|
| A lab (clinical session) | `cascade` | Its time blocks (its timetable rows), group assignments, staff, space and resource assignments go with it. The lab disappears from the timetable too, as intended. |
| A time block (a timetable row) | `cascade` | Its group assignments go with it |
| A person, space, resource, course or student group that is **in use** | `restrict` | Refused, with a list of the sessions using it. Deactivate it, or reassign those sessions first |
| A person, space, resource, course or student group **not in use** | Allowed | Removed cleanly |

Course codes are `on update cascade`: renumbering a course (for example a new-curriculum code) updates every session and coordinator link in one step.

### One change in the main record, updated everywhere

| You change… | Where | It updates automatically in… |
|---|---|---|
| A technician's name or spelling | `people` (once) | Every session, the master week view, the Year 1/2/3 views, the person's schedule, the exports |
| A technician on one session (Heidi → Kate) | That session's `session_staff` row | That session in the master, the year view that shows it, both technicians' schedules, the conflict check |
| A lab's time or date | The linked timetable `sessions` row(s) | **The public timetable**, master, year view, resource-demand totals for both the old and new day, conflict check |
| A lab's instructor | That lab's `session_staff` row | Lab screen, year view, and the timetable's instructor text (kept in sync by trigger), so swap/request matching still works |
| A room's name | `spaces` (once) | Every session in that room, everywhere |
| Animals needed for a lab | That session's `session_resources` row | Weekly animal totals, conflict and ratio checks |
| A course's coordinators | `course_coordinators` | Every view showing the CC, and the swap form's "notify the CC" (see the swap review) |
| A student's group membership (if stored, see Privacy) | `student_groups` links | Every block that group attends |

### Colours (reproduced as-is)

The Spy Hill sheet's colours are kept exactly and shown the same way. They're stored **on the item they belong to**, so they follow that item everywhere it appears (master view, year views, exports):

| Colour in the sheet | Stored on | Example |
|---|---|---|
| Text colour of one name inside a cell (green intern, red or blue name) | That assignment's row in `session_staff` (`text_color`) | `Kate/Jolinda` default + `(Alex Rivera)` green → two staff rows, the intern row green |
| Text colour of a whole cell (topic, time, space, resource) | The matching row: `clinical_sessions.style`, the time block's style, `session_spaces` or `session_resources` (`text_color`) | A topic written in red stays red |
| Cell fill colour | The session (or the specific field's style entry) | A yellow-filled lab stays yellow |
| Weekly events text colour | `week_events.text_color` | — |

- The importer reads each cell's formatting, including the mixed-colour text inside one cell, and stores the exact colour codes.
- In the editor, Melanie picks colours from the sheet's own palette (green, red, blue and the fill colours already in use), plus "none".
- The `.xlsx` export writes the same colours back, so exported sheets look like today's master.
- No meaning is attached to any colour. If the client later defines one (for example, red = tentative), it can become a real field without re-importing.

### How this meets the requirements
- **Multiple instructors, technicians, spaces and time blocks** (A): a lab links to any number of rows in `session_staff` and `session_spaces`, and any number of time blocks (timetable rows).
- **Enter once, reuse everywhere; change a technician once** (C): see the table above.
- **No manual updating of several copies of the same activity** (C): the year views, summaries and exports are generated, not stored.
- **What changed, when and by whom** (C): the `clinical_changes` trigger writes every change, so it can't be skipped.
- **Data integrity**: foreign keys and `restrict` rules make it impossible to end up with a session pointing at a person, room or course that no longer exists.

The new code uses supabase-js directly with these relational tables, instead of the Firebase compatibility layer the timetable uses.

---

## 4. Screens: the sheets as they are, every column linked to a requirement

**Rule: the screens look like the sheets.** Same tabs, same column order, same headings, same colours, same "several labs stacked under one day" layout. Melanie should recognise every screen as her spreadsheet. The difference is underneath: each cell is a linked database value instead of free text.

### 4.1 Tabs = the workbook sheets

| Tab on the lab screen | Same as sheet | Stored or generated |
|---|---|---|
| **Lab Schedule** (master) | Spy Hill → Lab Schedule | Stored. **The only place labs are edited** |
| **Courses and Coordinators** | Spy Hill → Courses and Coordinators | Stored (`courses`, `course_coordinators`) |
| **Year 1**: Block Week 200 · Tuesday 206-217 · Wednesday 204-213 · Friday 206-217 | Year 1 workbook schedule sheets | **Generated** from the master |
| **Year 1**: 5 Groups of 20 · 6 Groups of 17 · Student Groups A-Z · Student list | Year 1 group and student sheets | Group sheets stored; A-Z generated (re-sort) |
| **Year 2**: Science of What Goes Wrong · Sick Animals · Fundamentals Diag, Mgmt & Trtmt · Vets in Society | Year 2 schedule sheets | **Generated** from the master |
| **Year 2**: Class List · 4 Groups | Year 2 student/group sheets | Stored |
| **Year 3**: 505 Schedule | Year 3 schedule sheet | **Generated** from the master |
| **Year 3**: Class list · 3 Groups · 2 Groups · Assessment 3 Groups · Assessments 2 Groups | Year 3 student/group sheets | Stored. Assessment tabs show the same groups with the empty "Assessment Mark" column, as in the sheet (see 4.4) |

### 4.2 Lab Schedule tab: column by column

The sheet's layout is kept:
- **Rows:** one block of rows per week. Several labs stack under the same day.
- **Columns:** "Week of" and "Other Weekly Events" first, then six day groups exactly as in the sheet: **Monday · Tuesday · 1st Year Tuesday Morning · 1st Year Wednesday · 2nd Year Thursday · 1st Year Friday**. Each group has the same 8 columns.

| Sheet column | What it holds (example) | Stored as (linked) | Requirement it serves |
|---|---|---|---|
| **Week of** | 2026-08-24 | `academic_weeks.week_start`. The semester and week number come from it | B: navigate weeks, semesters, the academic year |
| **Other Weekly Events** | "Anest and Analges Rotation (Hordle)", "Fall Break" | `week_events` → week | A: other things happening that week (4th-year rotations, events) |
| **Date** | 2026-08-28 | The lab's timetable rows (`sessions.date`) | A: date. **Shared with the timetable** |
| **Course** | 200 | `clinical_sessions.course_code` → `courses` (year comes from the course) | A: course, year, semester. Coordinator is looked up through the course |
| **Lab** (the column headed with the day name) | "Bovine Hndlg/Rstrnt Basics" | `clinical_sessions.topic`, also on its timetable rows | A: lab topic. **Shared with the timetable** |
| **Time** | "8:30-9:15 / 9:45-10:30 / 11:00-11:45" | One timetable row per time block (`sessions.start_time`/`end_time`). Shown joined with " / " exactly like the cell | A: start/end times, multiple blocks. **Shared with the timetable** |
| **Instructor** | "Olchowy (Stover, Dias, Camargo)" | `session_staff`: Olchowy = primary; Stover, Dias, Camargo = secondary, all → `people`. Shown as `Primary (Secondary, …)` like the cell | A: primary and additional instructors. Synced to the timetable's instructor text |
| **Tech (Intern)** | "Kate/Jolinda (Alex Rivera)" with the intern in green | `session_staff`: Kate, Jolinda = technicians; Alex Rivera = intern; colours kept per name. Shown exactly as the cell, green and all | A: lead and assigned technicians, interns. The first technician listed is the lead, as in the sheet; Melanie can change who is lead |
| **Space** | "Bovine", "SA Sx", "160G" | `session_spaces` → `spaces` | A: lab space or facility. B: filter by space; conflict check |
| **Animals/ Resources** | "15 Cows", "Simulators", "Live Cows / Cadaver" | `session_resources` → `resources` with quantity. Shown as the cell text | A: animals and resources with type and quantity. B: animal totals per day; competing demand. Phase 2: animal rules |
| **Hours** | 8, 3, 0 (only 6 cells filled all year) | `clinical_sessions.hours`, a number kept **as-is**, with no meaning assumed | Kept because it's in the sheet. Totals per person or week can be added once its meaning is confirmed |

**Requirement items with no column of their own in the master sheet**, and where they appear without changing the layout:

| Requirement | Where it lives in the sheets today | On screen |
|---|---|---|
| Student groups (A: letter or colour group) | Year sheets' "Time/Group" cells (Groups AB, Orange…) | Year tabs, exactly as today. On the master, a hover on the Time cell shows which group is in each block |
| Notes, special requirements (A) | Year sheets' "Notes" column ("Sim/Cadaver only – no support for sedation") | Year tabs' Notes column as today; a note marker on the master cell. Stored once on the lab |
| Semester (A, B) | Implied by the week | Comes from `academic_weeks`, used by filters |
| Conflicts (B, Nice-to-have) | Spotted by eye | The conflicting cell gets an outline; hovering explains the clash (Section 5). The sheet layout doesn't change |
| Change history (C) | Only "last updated Oct 19" in the title | The title cell shows "last updated" automatically. The history panel shows who changed what |

### 4.3 Year schedule tabs (generated): column by column

These keep each sheet's exact layout: course title row, "Date | Lab | Instructor | Time/Group …", the time headers row (for example `8:30-9:15 | 9:45-10:30 | 11:00-11:45`), group cells, and the room/notes column.

| Year-sheet column | Comes from (linked) | Requirement |
|---|---|---|
| Course title row ("Block Week 200 – Introduction to Veterinary…") | `courses` | A: course |
| Date | The lab's timetable rows | A: date |
| Lab | `clinical_sessions.topic` | A: topic |
| Instructor | `session_staff` → `people`, same `Primary (Secondary)` format | A: instructors |
| Time headers (`8:30-9:15`…) | The distinct time blocks of that day's labs | A: multiple time blocks |
| Group cells ("Groups AB", "Orange", "Group 1") | `block_groups` → `student_groups` | A: student groups |
| Room / Notes column ("Classroom", "Large Sx", "Live Cows") | `session_spaces` / lab notes / `session_resources` | A: space, notes, resources |
| Sheet notes (for example "* No Live Animal Use on Tuesday") | Stored once as a note on that tab | A: scheduling considerations |

Because these tabs are generated, an edit on the master changes them instantly. Year tabs are read-only, even for Melanie: she edits once, on the master.

### 4.4 Student and group tabs: as in the sheets

- **Shown as in the sheets:** group lists with student names (5 Groups of 20, 6 Groups of 17, 4/3/2 Groups), Student Groups A-Z, and the class lists (name, email, class size, mailing list).
- **Assessment tabs:** shown with the same layout, including the "Assessment Mark" column. **All mark cells are empty in the current files**, so no marks are imported. Since these are student records, the column stays empty unless the client confirms marks should be entered here.
- **Who sees student data:** students' names and emails are personal information, so these tabs, like the whole lab screen, are visible only to Melanie, never the public or the timetable. The repo still never contains the workbooks or the names.

### 4.5 Other screens

1. **Week view of the Lab Schedule tab**
   - Previous/next week and a semester/week picker. The full tab scrolls the whole year, like the sheet.
   - Filters: course, year, instructor, technician, space, resource. Rows not matching are hidden; the layout is unchanged.
2. **Session editor** (Clinical Scheduler only)
   - Form with add/remove rows for time blocks, staff, spaces and resources.
   - Typing a name picks from the central `people`, `spaces` and `resources` lists, which prevents spelling variants such as "McCorkall" vs "McCorkell".
   - Conflict warnings appear on save.
3. **Weekly resource summary**
   - Animals and resources by day for the selected week, which answers "how many cows do we need Tuesday?".
   - Conflicts listed with the sessions involved.
4. **Lists** (Clinical Scheduler only): people, spaces, resources, courses and coordinators.
5. **Change history**: per session, plus a global feed showing who, when, and the old → new value.
6. **Year views**: Year 1, 2 and 3 lab schedules generated from the master, in the same time-block × group grid as today's year workbooks. They are read-only and always current: when the master changes, these change with it.
7. **Export**: the master for the selected week or range to `.xlsx` in the familiar Spy Hill layout. Each year view can also export to `.xlsx` in its current workbook layout, so anyone who still needs the files gets them generated rather than hand-maintained. Plus a printable page for planning meetings.

---

## 5. Conflict detection

| Check | Phase | Severity |
|---|---|---|
| Same space booked in overlapping time blocks | 1 | Warning |
| Same instructor or technician in overlapping blocks | 1 | Warning |
| Resource quantity used across overlapping sessions exceeds `quantity_available` | 1 | Warning |
| Missing assignment (no instructor, no technician, no space) | 1 | Warning |
| Same animal group used on consecutive days | 2 | Set per rule (warning or block) |
| Students per animal above the protocol limit | 2 | Set per rule |
| Uses per week or term above the limit | 2 | Set per rule |

Each warning names the sessions that clash and explains the problem, for example: *"Bovine space: '304 Asepsis' (Tue 1:30–4:30) overlaps 'Bovine Handling' (Tue 1:15–2:00)."* The requirements ask for this.

- **Warnings** save after confirmation.
- **Blocks** refuse to save until resolved, and only for rules marked "block" in `animal_rules`. The protocol owner must validate the rules before anything is set to block.

---

## 6. Import (one-time migration from the spreadsheets)

A Node script, `scripts/import-clinical.mjs`, follows the same pattern as `db/migrate-to-supabase.mjs`:
1. **Read** the Spy Hill master with cell formatting, so the green intern text is detected. **Every session comes from the master.**
2. **Parse** every cell into structured rows:
   - Split multiple times.
   - Split `Primary (Secondary, …)`.
   - Split technician and intern.
   - Match names against the people list, creating new entries when there's no match.
   - Match spaces and resources.
3. **Enrich from the year workbooks** (optional, additive only). Match each master session to its year-workbook row by date and topic, and copy only what the master doesn't have: which student group is in which time block, plus extra notes. **The master always wins.** A year-workbook row with no matching master session is not imported; it's listed in the report.
4. **Dry run.** Write a review report (`.xlsx`) for the Clinical Scheduler to check. It lists:
   - every session found;
   - every cell the parser didn't fully understand;
   - every place a year workbook disagrees with the master (time, instructor or room), so mistakes in the copies can be spotted.
5. **Apply** to staging Supabase only after the report has been reviewed and the confirmation flag is given.
6. **Verify** with row counts and spot-checks against the spreadsheet.

The spreadsheets are **never committed** to the repo, which is public. Parser tests use small made-up sample files.

---

## 7. Privacy

- The workbooks contain **student names, emails and assessment marks**. The GitHub repo is public.
- **Student names and emails are imported and shown as in the sheets** (decision: design as-is), in their own tables (`students`, `student_group_members`).
- **Access to them is restricted at the database level:** Melanie only. Never the public, never the timetable, and never shown on the lab schedule itself, which uses group labels ("Groups AB", "Orange").
- **Assessment marks:** the mark columns are empty in every current file, so nothing is imported. The column is shown empty, as in the sheet. Entering marks would make this a gradebook, which needs the client's explicit approval first.
- Workbooks and import reports stay out of git (`.gitignore`) and out of the hosting deploy (`firebase.json` ignore list).

---

## 8. Phases

| Phase | Delivers | Rough effort |
|---|---|---|
| **0. Confirm** | Answers to the open questions; Clinical Scheduler named | — |
| **1a. Foundation** | Tables, Clinical Scheduler role and single-editor rule, row-level security, change-history trigger, automated tests (PGlite) proving nobody else can write | 3–4 days |
| **1b. Import + link** | Parser; matching each Spy Hill lab to the existing 626 timetable lab rows; dry-run review report (matched / new / unmatched); staging load; instructor-sync trigger; verification that the timetable still shows every lab | 6–8 days |
| **1c. Week view + editor** | Master week view, filters, session editor, central lists, generated Year 1/2/3 views | 6–8 days |
| **1d. Conflicts + export** | Room, staff and resource conflict warnings, resource summary, `.xlsx` and print export | 3–4 days |
| **1e. Test with the Clinical Scheduler** | Real use on staging, fixes | 1 week (calendar time) |
| **2. Compliance** | Animal rules (configurable, warning or block), animal-use summaries, fuller conflicts, change reports | 1–2 weeks, once protocols are provided |
| **3. Automation** | (Lab ↔ timetable sharing is now in Phase 1.) Link the timetable's **lectures and other non-lab sessions** to the same `courses` and `people` tables, so the whole timetable follows the "one fact, one place" rule. Links to authoritative university course and instructor data where possible. | To be scoped |

Phase 1 is the "minimum viable clinical scheduling" in the requirements' Priority 1.

---

## 9. Open questions for the client

1. ~~Who is the Clinical Scheduler?~~ **Answered:** Melanie Frank (`melanie.frank@ucalgary.ca`). The admin is **not** a backup editor.
2. ~~Who may view?~~ **Answered:** labs are presented in the timetable exactly as today, to the same audience. The Lab Scheduling screen (back end, including student tabs) is Melanie's only.
3. ~~Colour meanings in the Spy Hill sheet?~~ **Answered:** reproduce all colours as-is (text and fill), with no meaning attached. See Section 3, "Colours".
4. ~~Which source wins?~~ **Answered:** the Spy Hill master always wins. The year workbooks are derived from it.
5. ~~What is the "Hours" column?~~ **Answered:** keep it as-is, a number on each lab shown in the same column (only 6 cells are filled today). No meaning assumed.
6. ~~Do we need student names?~~ **Answered:** yes, as in the sheets (group lists and class lists), with restricted access. Assessment marks stay empty (all empty today).
7. ~~Separate tool or same as the timetable?~~ **Answered:** a separate screen, but the **same sessions** as the timetable with more detail behind them (see Section 3, "Linking to the timetable").
8. **Animal Care Protocol rules** (Phase 2): who supplies the actual limits and protocol numbers, and who validates them?
9. **Resource quantities available**, for example how many cows or simulators exist, to drive "competing demand" warnings.
10. ~~Change requests on labs?~~ **Resolved by #11:** they work as today. The approved change writes the shared timetable row, and Melanie sees it on the lab screen and in the change history.
11. ~~Admin edits to lab rows?~~ **Answered:** the admin does **not** lose edit access. Admin edits flow into the lab screen because the rows are shared.

---

## Appendix A. Every sheet, and where it goes

The four workbooks have 22 sheets. "Linked view" means the tool generates that layout from the main tables; nothing is stored twice.

**Spy Hill Lab Schedule (master), 2 sheets**

| Sheet | Contents | Becomes |
|---|---|---|
| Lab Schedule | 36 weeks × Mon–Fri. Date, course, lab, time(s), instructors, tech (intern), space, animals/resources, hours. "Other Weekly Events" column. Text and fill colours. | `clinical_sessions` linked to the timetable's existing lab rows (new rows only where none exist), `session_staff`, `session_spaces`, `session_resources`, `week_events`, `academic_weeks`, plus `people`, `spaces` and `resources` built from the names found. Colours kept as-is. |
| Courses and Coordinators | 24 courses, names, coordinators (including the "New Curriculum 3rd Year" section) | `courses`, `course_coordinators` (linked to `people`) |

**Year 1 Labs, 8 sheets**

| Sheet | Contents | Becomes |
|---|---|---|
| Block Week 200 | Block-week labs × 3 time blocks × groups AB/CD/EF, with rooms | Group-to-block links (`block_groups`) for those master sessions. **Linked view:** Year 1 → Block Week |
| Year 1 Tuesday 206-217 | Tuesday labs for 206/217, groups, notes ("No Live Animal Use on Tuesday") | Group-to-block links and notes. **Linked view:** Year 1 → Tuesday |
| Year 1 Wednesday 204-213 | Wednesday labs for 204/213 × groups | Same. **Linked view:** Year 1 → Wednesday |
| Year 1 Friday 206-217 | Friday labs, 6 time blocks × colour groups (Purple, Orange…) | Same. **Linked view:** Year 1 → Friday |
| 5 Groups of 20 | Colour groups (Orange, Yellow, Green, Blue, Purple) and their students | `group_sets` "5 colour groups" + `student_groups` + `student_group_members` (restricted, see Privacy) |
| 6 Groups of 17 | Letter groups A–F and their students | `group_sets` "6 groups" + `student_groups` |
| Student Groups A-Z | Each student's 6-group and 5-group letter, alphabetically | **Not stored.** It's a re-sort of the two sheets above, so it becomes a **linked view** (restricted, if student names are kept) |
| Student list | Class of 2030 names, emails, class size, mailing list | `cohorts` (class of 2030, 100 students, mailing list) + `students` (names, emails; restricted) |

**Year 2 Labs, 6 sheets**

| Sheet | Contents | Becomes |
|---|---|---|
| Science of What Goes Wrong | 304 labs × groups AB/CD, with spaces | Group-to-block links. **Linked view:** Year 2 → 304 |
| Sick Animals | 315/317/319 labs, 4 time blocks × groups A–D, notes ("Sim/Cadaver only", "Live Cows") | Group-to-block links, notes. **Linked view:** Year 2 → Sick Animals |
| Fundamentals Diag, Mgmt & Trtmt | 308 labs × 2 blocks, groups AB/CD | Same. **Linked view:** Year 2 → 308 |
| Vets in Society | 313 labs; times "waiting on info" | Same. Rows with no times are flagged in the import report |
| Class List | Class of 2029 names, emails | `cohorts` (class of 2029) + `students` (restricted) |
| 4 Groups | Groups A–D and their students | `group_sets` "4 groups" + `student_groups` |

**Year 3 Labs, 6 sheets**

| Sheet | Contents | Becomes |
|---|---|---|
| 505 Schedule | 505 labs × 3 time blocks × Groups 1–3 | Group-to-block links. **Linked view:** Year 3 → 505 |
| Class list | Class of 2028 names, emails | `cohorts` (class of 2028) + `students` (restricted) |
| 3 Groups | Groups 1–3, each with its **standard time pattern** (for example, Group 1 = 8:30–10:30 & 11:00–1:00) and students | `group_sets` "3 groups". Each group's time pattern is stored on the group and used to check that blocks match it |
| 2 Groups | Groups 1–2 and their students | `group_sets` "2 groups" |
| Assessment 3 Groups | The 3 groups plus an **assessment mark** column (all mark cells empty) | Shown as in the sheet, built from the "3 Groups" members (linked, not copied). Mark column shown empty; nothing to import |
| Assessments 2 Groups | The 2 groups plus an **assessment mark** column (all mark cells empty) | Same, built from "2 Groups" |

**What this shows about linking:**
- The same lab appears in the **master** and again in a **year sheet**. In the tool it's **one session**, and the year sheet becomes a view of it.
- The same students appear in up to **four group sheets** (for example 6 Groups, 5 Groups, A–Z, Assessment). In the tool each student group is stored once, and the other layouts are views.
- One edit in the master (a time, technician or room) therefore shows up in the year views with no second edit. Today it has to be copied into each workbook by hand.
