# Product

<!-- impeccable:product-schema 1 -->

## Platform

web (desktop and phone are both first-class)

## Users
- Primary: engineers (CFD, FEA, simulation, design) who launch virtual desktops and HPC jobs, move files and open a quick shell, then get back to their real tools. They use it on large monitors for long sessions, on a laptop between meetings, and on a phone to check a job, see a cost or stop a desktop.
- First-class: platform administrators who run one or more clusters: users and groups, projects, queues, desktops, software stacks, settings, health and capacity.
- Cost readers: finance and team leads (the Reporting group) who read spend by user, project and storage type.

## Product purpose
IDEA is a portal for engineering HPC and virtual desktops: remote desktops (DCV), PBS jobs and queues, shared storage, and costs. Success means engineers get compute fast and use it efficiently, administrators run the platform from one place, and nobody is surprised by the compute bill.

## Positioning
Cost is always in view. Every surface shows what the work costs, using the cloud provider's billed numbers where they are collected and a clearly labelled estimate where they are not. The portal is fast, light on resources and carries a handful of dependencies.

## Constraints
- Feature parity with the previous portal is mandatory. The new UI goes further, not sideways.
- Same API: the UI is a client of the existing API.
- Same URLs: existing deep links (hash routes such as #/home/my-costs and #/soca/active-jobs?view=nodes) keep working, redirected if moved.
- Accessibility: WCAG 2.2 AA, keyboard complete, screen-reader names, contrast in both themes.
- Runs in restricted regions with limited outbound access: fonts and assets are self-hosted, nothing loads from a CDN.
- Optional agent operability: semantic, agent-operable pages. The portal works fully without it.
- Minimal dependencies: React, react-router, TypeScript and Vite, plus the terminal (ghostty-web), the code editor (CodeMirror) and nunjucks. No component library.

## Accessibility
WCAG 2.2 AA in light and dark themes. Every action is reachable by keyboard. Respects reduced motion. Tap targets of at least 44px on phones.

## Design brief
- Feel: mission control. Ocean-dark, dense, calm, numbers first. Copper only where money or an action is.
- Quality bar: a flagship redesign. Exact color and engineering-grade craft, no generic dashboard. Equally finished on a 375px phone and a 2560px monitor.
- Measure against: Linear (speed, keyboard, ⌘K), Grafana / Datadog (time controls, drill-down), Vercel / Railway (live state, logs, resource cards), Tailscale admin (plain, trustworthy tables).
- Type: MesloLGS Nerd Font (Apache-2.0 / MIT, subset WOFF2, self-hosted) for numbers, IDs, code and the quick shell; Geist (OFL, self-hosted) for prose and UI.
- Palette: Ocean #152536 and Tan #CCC8C3 as primaries, Copper #CF6D46 as accent (Dark Copper #AF5B3A where more contrast is needed), Plasma #EF60A3 as a rare accent. Sentence case everywhere; voice is specific and active.
- Deployments supply their own logo (app.logo or /logo.png); the UI never redraws it.
