# Chrome Web Store listing

The first submission was rejected on 2026-12-10 for keyword spam (Yellow Argon):
its description listed supported products. Do not name any product or company in
the fields below.

## Name

TabPilot

## Summary (132 characters at most)

Let a coding agent on your computer use the browser tabs you allow, with site approvals and a stop button.

## Category

Developer Tools

## Description

TabPilot lets a coding agent on your computer work in your browser, in the tabs you allow.

Your agent can open pages, read them, click, type, fill in forms, take screenshots and check the console. This helps when you want it to test a change on a local site or repeat a routine task in a dashboard.

You stay in control:
- Each agent session works in its own coloured tab group.
- New sites ask for your approval.
- Actions such as paying, sending or deleting ask again.
- One button or shortcut stops everything.
- The side panel shows what happened.

TabPilot works locally. It has no account and no analytics, and the extension talks only to the TabPilot program on your computer. Your agent may send page content to the AI service it uses.

This extension needs the free TabPilot command-line program. Setup steps are on the project page.

## Single purpose

Let a local coding agent control the browser tabs the user allows.

## Permission reasons

| Permission | Reason |
|---|---|
| `debugger` | Sends real clicks and key presses, takes screenshots, and reads console and network activity in tabs the agent controls. |
| `nativeMessaging` | Connects to the TabPilot program on the user's computer. This is the extension's only connection. |
| `tabs` | Opens, closes and lists the tabs in an agent's group, and checks a tab's address before each action. |
| `tabGroups` | Keeps each agent's tabs in a separate, labelled group. |
| `webNavigation` | Detects when a page has finished loading, or failed to load. |
| `sidePanel` | Shows approvals, activity, settings and the stop button. |
| `storage` | Saves site approvals, settings and the profile name on the device. |
| `notifications` | Tells the user when an approval is waiting. |
| `offscreen` | Builds screen recordings and processes images, which a service worker cannot do. |
| `downloads` | Saves a recording when one is exported. |
| `alarms` | Keeps the local connection alive. |
| Access to all sites | The user decides which sites the agent works on, so they cannot be listed ahead of time. Each site needs approval before the agent uses it. |

Remote code: none. All code ships in the package.

## Data use answers

- Handles website content and web history (addresses of controlled tabs).
- Not sold, not used for unrelated purposes, not used for credit checks.
- Privacy policy: https://github.com/jnikhil652/tabpilot/blob/main/PRIVACY.md

## Screenshots to take (1280 × 800)

1. An agent filling in a form on a local test site, with its tab group visible.
2. A site approval in the side panel.
3. The activity list.

Use the fixture site in `e2e/fixtures`. Show no real accounts and no product names.
