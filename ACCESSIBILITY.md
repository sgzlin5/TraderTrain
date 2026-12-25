# Accessibility Statement

TraderTrain is a local-first trading simulator and backtesting workspace with
data-dense charts. We want the application to be usable by people with a wide
range of abilities and assistive technologies. This statement describes our
current commitment, supported environments, and known limitations.

## Commitment

We aim to improve accessibility incrementally and to align new UI work with
recognized practices such as the Web Content Accessibility Guidelines (WCAG)
2.2 AA where practical. This project has not yet completed a formal external
accessibility audit, so we do not claim full conformance.

Accessibility is part of the contribution and review process: controls should
have accessible names, state should not be conveyed by color alone where
possible, and keyboard users should be able to reach primary workflows.

## Supported Environments

- **Browsers**: current Chrome and Edge on Windows are the primary supported
  environments. Other modern Chromium-based browsers may work.
- **Display**: desktop and laptop displays; the interface is designed for mouse
  and keyboard use.
- **Languages**: Simplified Chinese (`zh-CN`) and English (`en-US`) UI.
- **Themes**: dark and light themes, plus chart color customization.
- **Reports**: session reports can be printed or saved as PDF from the browser.

## Accessibility Features

- Keyboard shortcuts for replay playback and stepping, remaining in the chart
  workspace, and closing panels/dialogs with `Escape`.
- Accessible names and titles on many icon-only controls, including language,
  theme, data, archive, indicator, and drawing controls.
- Native checkboxes, selects, inputs, buttons, and dialog roles for standard
  form and modal flows.
- Text labels and numeric values alongside chart visualizations in reports and
  trade tables.
- Responsive layout and browser zoom for standard UI panels.

## Known Limitations

We are actively working to reduce these barriers:

- Chart canvases (candlesticks, indicators, drawings) are primarily visual and
  are not fully accessible to screen readers. Numeric readouts and reports
  provide alternative summaries for some workflows.
- Drawing tools and chart interactions rely heavily on pointer drag/drop;
  complete keyboard equivalents for every drawing operation are not yet
  available.
- Some older panels, dynamic chart controls, and third-party Vela/LuxAlgo UI
  components have not been systematically audited for WCAG contrast, focus
  order, or screen-reader announcements.
- Screen-reader testing has not yet covered every supported workflow, browser,
  or operating-system combination.
- Course content and some auxiliary messages may still be in Chinese while
  localization work is in progress.

## Reporting an Accessibility Barrier

Please use the GitHub issue template **Accessibility issue** (or open an issue
with the `accessibility` label) and include:

- The page or workflow where the barrier occurred
- Browser, operating system, zoom level, and assistive technology used
- Steps to reproduce, expected behavior, and actual behavior
- Whether keyboard-only use, screen reader, high contrast, or magnification was
  involved
- Screenshots or recordings if they do not contain personal data

If you prefer not to open a public issue, contact the maintainer at
`359632954@qq.com` with `[TraderTrain Accessibility]` in the subject. We review
accessibility reports as part of normal maintenance; fixes are prioritized based
on impact and release scope.
