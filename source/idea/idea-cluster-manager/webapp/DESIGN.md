# IDEA web UI design system ("mission control")

The visual and component contract for the web portal UI.

## Principles
- Engineers first, cost always in view, admins first class.
- Dark first and dense. The screen sits next to CAD/CFD tools. Light theme is supported but secondary.
- Numbers, IDs, paths, code and the shell use the mono face. Prose and labels use the sans.
- Copper marks money and the primary action, and nothing else. Never large copper areas.
- Every number that can drill down links to its detail. The period and filters live in the URL.

## Tokens (src/ui/tokens.css is the source of truth; tokens.test.ts checks AA in both themes)
| token | dark | light | use |
|---|---|---|---|
| --bg | #0B1520 | #F6F4F1 | page |
| --bg-sunken | #08111A | #ECE9E5 | shell, code |
| --surface | #111E2B | #FFFFFF | panels |
| --surface-2 | #0D1824 | #F9F8F6 | rows and cards inside panels |
| --surface-raised | #152536 (Ocean) | #FFFFFF | buttons, selected nav |
| --selected | #1A2C3F | #E8EBEF | selected row, selected option (neutral: copper stays for money and the primary action) |
| --hover | #172839 | #F1EEEA | row and control hover |
| --line | #1F3246 | #DEDAD5 | panel borders, row rules |
| --line-strong | #2A4058 | #C9C4BE | inputs, buttons |
| --text | #E9E5DF | #152536 | body |
| --text-2 | #A9B4C0 | #4A5A6A | secondary |
| --text-3 | #8A98A6 | #5A6672 | captions (still AA on its surface) |
| --accent | #CF6D46 (Copper) | #AF5B3A (Dark Copper) | primary button fill, money |
| --accent-text | #E3875F | #9A4F32 | copper text (money) and the focus ring; links are --text |
| --on-accent | #0B1520 | #FFFFFF | text on an accent fill |
| --ok | #5FC7B6 | #1B6E61 | running, available, healthy |
| --warn | #E3A857 | #8A5A10 | idle, scarce, near budget |
| --danger | #F2A09B text, #DE2F27 border | #B3261E | destructive, failed |
| --info | #6E9CC6 | #2F6390 | starting, queued, neutral series |
| --plasma | #EF8FBF text, #EF60A3 marks | #B8326F | rare emphasis: forecast and budget crossing, "billed through" marker |
Chart series, in order: jobs #5B8DB8, desktops #CF6D46, storage #CCC8C3 (Tan), platform #5F6F80, then #5FC7B6, #E3A857, #8E7BB8. Storage categories are steps of one stone hue (the storage series' family), never a facet or status colour, lightest to darkest: ssd, capacity_pool, throughput, scratch, backups, transfer, other. Dark #E5E1DC #D4CEC6 #C4BBB1 #B3A99B #A39685 #92836F #7D705E; light #897C6C #7B6F60 #6D6255 #5E554A #50493F #423C34 #332F28. Each is 3:1 on panels and neighbours stay apart (tokens.test.ts).
Radius 6px controls, 8px panels. Spacing scale 4/8/12/16/20/24/32. Row height: 40px default, 32px compact.

## Type
- Sans: Geist (self-hosted woff2 in public/fonts, OFL). Weights 300 for h1, 400 body, 500 labels/headings, 600 sparingly.
- Mono: MesloLGS NF (self-hosted woff2, subset to Latin + Powerline/Nerd prompt glyphs, Apache-2.0/MIT) with tabular numbers. Class `.mono` or `<Mono>`.
- Scale: h1 34/300, h2 18/500, a panel's own title 16/500 sans in sentence case (--text), table column heads 11px mono uppercase 0.08em tracking (--text-3), body 14, small 12-13. No mono caps section titles: mono is for figures, code, timestamps and column heads, not for panel or section labels.
- Sentence case everywhere. No exclamation marks in UI copy.

## Components (src/ui)
The kit keeps the prop names and `detail` event shapes the pages already use, so ports are mechanical. The look is ours. Every interactive element is a real button, link or input. Keyboard-complete, with a visible `:focus-visible` ring (2px --accent-text). Touch targets are at least 36px, 44px on phone.
Primitives: Box, SpaceBetween, Grid/ColumnLayout, Container (panel), Header, Button, ButtonDropdown (menu), Link, Alert, StatusIndicator, Badge, Spinner, ProgressBar, Input, Textarea, Select, Multiselect, Checkbox, Toggle, RadioGroup/Tiles, SegmentedControl, FormField, Form, Modal, Tabs, ExpandableSection, Popover, KeyValuePairs, CopyToClipboard, Pagination, TextFilter, PropertyFilter (simplified, keeps the URL query contract), DatePicker/DateRangePicker (native inputs inside), TimeInput, TagEditor, CodeEditor (CodeMirror 6, only the languages used), Toasts (replaces Flashbar and react-toastify), Table (sticky header, server sort and paging, selection, column prefs keyed exactly as today), Charts (own SVG: line, stacked bars, stacked area, donut/pie, bar; tooltip + table fallback for screen readers).
Shared wrappers keep their names and props: IdeaAppLayout, IdeaListView, IdeaTable, IdeaForm, IdeaFormField, IdeaWizard, IdeaSplitPanel, IdeaKeyValue, IdeaModal, IdeaSideNavigation, IdeaNavbar.

## Layout rules
- Peers in one row share its height: cards, tiles and panels side by side in a Grid or ColumnLayout fill the row, content from the top and actions at the bottom. A side panel beside a form or editor (the launch summary, the script workbench) aligns to the top instead, because it is not a peer.
- Width: every page fills the window, from a phone to 4K; no page has a maximum. What stays bounded is what is read or typed: prose at 72ch, form fields at 640px, a desktop preview at 480px. Spare width goes to more columns: Home stands the month's spend beside the desktops from 1800px, the Settings landing goes to two columns from 1500px.
- Tables: numbers end-aligned in the mono face (`align: 'end'`, never wraps). A sortable end-aligned header puts its sort icon before the label, so the label's edge lines up with the numbers under it.
- Table width: one column takes the spare width (`grow`, else the row header); the others sit at their content width. Short values (`nowrap`) never wrap. Wrapping text breaks between words, never inside one.
- Table height: the page scrolls, not the table. Column heads stick under the app header. A list pages with its pager; it never also scrolls inside a box.
- Narrow tables: a table wider than its box fades at the right edge; a cost or actions column can stay pinned at the end (`stickyColumns.last`); columns that matter less leave first (`hideBelow`, in px of table width). Phones get cards, with the pager repeated under a long list.
- Loading: skeleton rows at row height (cards on phone), never a lone spinner. A list that failed to load says so once, in the alert with Try again.
- Touch: text links, breadcrumbs and inline triggers get a 44px hit area from padding cancelled by a negative margin, so nothing moves.
- One primary (copper) button per page. Page-level links to other tasks are normal buttons. Desktop cards are the exception: each card's next step (Start when stopped, Connect when running) is copper, with Shell beside it as its negative (`accent`: copper edge and icon, neutral body, half the width), on My desktops and on Home, and Launch desktop gives up its copper there.
- The word for powering a desktop on is Start everywhere, never Power on or Resume. The word for a terminal is Shell everywhere, never Terminal.
- Shell sits beside every Connect, Start and Stop on a person's own Linux desktop (`DesktopShellButton`): disabled with its reason while the desktop is stopped.
- While a desktop starts or stops, its card draws no Connect, Start or Shell: one line says what opens when it gets there.
- A control that can never work for what is on screen is left out (Hibernate on a system that cannot, Shell on Windows). One that will work later is shown disabled with its reason.
- Desktop cards share one component and stylesheet (`VirtualDesktopSessionCard` in `virtual-desktop-session-card.tsx` / `desktop-card.css`): compact on Home (no addresses, schedule, cost, or menu; keeps Manage) and full on My desktops and Shared. Every state keeps the same 16:9 screen slot so rows align: live screens connect on click, resting stopped screens show a power or moon icon with how long ago it stopped (plus Memory saved when hibernated) and start on click for the owner, and failed screens hold the error and reason without a red border. Header order is identical on both pages (name, status, OS and mono size, project or Shared by owner). Full cards group copyable addresses and monthly cost in one hairline strip above flat equal-height actions; wide cards grow the screen up to 1120px beside the details and actions, and phones stack in one column with 44px controls.
- Launch panel (`VirtualDesktopCreateSessionForm` in `virtual-desktop-create-session-form.tsx` / `desktops.css`): docks to the right edge from 1000px (`clamp(380px, 28vw, 460px)`), opens as a sheet over a scrim from 640 to 999px, and fills the screen on phones with 44px targets. One complete vertical outline (`User` in admin view, `Project`, `Work`, `Software`, `Machine`, `Name and storage`) runs along a left marker rail that fills to `--ok` as steps settle. One step opens in place at a time; waiting steps show only their name, single-option steps settle automatically as non-interactive rows (`Only option`), and pressing any other finished row reopens it without invalidating answers. `Work` asks unpreselected (`Can run on ARM`, `Needs x64`, `Needs a GPU`) with live same-size CPU comparisons and `from` cheapest-offered GPU pricing (`Choose the card in the Machine step`), keeping the same words in the finished row. `Software` lists only matching stacks with processor suffixes trimmed, OS chips when both exist, and search over 8 rows. `Machine` leaves no size preselected: up to four hairline radio rows (use-case label or GPU card and memory, `vCPU · GiB`, copper hourly rate, mono type), typed minimums, an in-place `All N types` view, and `Use any EC2 instance type` in the administrator empty state. `Name and storage` is the final step, reading as its values when closed and opening once `Machine` is answered. The pinned footer names the first missing answer until complete, then holds the receipt (type, specs, warning/hibernate consequence, copper 8-hour day total and hourly rate) and full-width `Launch desktop`. While a launch runs, the footer swaps the button for a live zone-by-zone AWS status block (keeping settled refusals with the server message and a one-click like-for-like swap or Machine-step action when every zone refuses). Availability readings print `Likely available` unless confirmed by a recent launch, shown on GPU sizes in pickers while CPU sizes stay quiet.

## App shell
- Header: logo (app.logo or /logo.png) + IDEA, cluster name as plain text (no switcher), ⌘K jump box, cost lens pill (MyCosts.GetCostTicker, same refresh rules), notifications bell, Shell button, user menu (account, preferences, sign out).
- Left nav: user section (Home, Desktops, Jobs, Files, Shell, Costs) and an Admin section, from the same task/module gating as today. Stacks above content on phone.
- Toasts top-right, cleared on page change, like the Flashbar today. Help opens in a side panel keyed by ideaPageId.
- Theme toggle and compact mode in preferences (same storage keys as today).

## Rules
- No component library, no icon font. Icons are inline stroke SVGs in src/ui/icons.tsx.
- No new runtime dependency without a line in the PR saying why the platform can't do it.
- Charts: hatched + 35% opacity for days Cost Explorer hasn't billed; a dashed --plasma line marks "billed through".
- No gradients except the chart colormap, no glow, no glass, no emoji, no left-border-accent cards.
