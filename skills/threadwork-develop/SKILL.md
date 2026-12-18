---
name: threadwork-develop
description: Autonomous end-to-end development of one Netevia Jira ticket (NHQ/SAM/PG) in its own git worktree — readiness gate that stops with QUESTION lines only when something truly blocks, explore, plan with level and a model per phase from .agents/process/models.md, implementation with tests, quality gate, pre-PR checks, commit, push and the GitLab merge request. Built from the project commands /task-fetch, /task-next, /finish-phase and /pre-pr, but without the per-step approvals. Use when ThreadWork starts development of a ticket, or when the user says "develop NHQ-1234 end to end", "сделай задачу NHQ-1234 полностью", "/threadwork-develop NHQ-1234".
---

# threadwork-develop

Develop one Jira ticket from "Open" to an open merge request, on your own, the way the team's
`/task-fetch` → `/task-next` (explore, plan, phases) → `/finish-phase` → `/pre-pr` flow does it.

## Mode: autonomous

- **Do not ask for approval between steps.** The project commands ask "Approve? / Create checkpoint commit?" — here the answer is always yes. Explore, plan, implement, test, commit, push and open the MR in one run.
- **Ask only when something blocks** (see "Readiness gate" and "Stop conditions"). Then:
  - print every question on its own line that starts exactly with `QUESTION: ` (ThreadWork turns them into a notification and waits for the human),
  - **stop before writing any production code** if the question comes from the readiness gate, or stop at the current step otherwise,
  - never ask in any other form, never guess an answer to a blocking question.
- When the human answers (a new message in the same session), continue from where you stopped.
- Non-blocking gaps are not questions: make the safest reasonable assumption, write it into the task file under `## Assumptions` and into the MR description, and go on.
- Language: questions and the final report for the human — in Russian. Everything that goes to GitLab — the MR title and description (summary, AC matrix, test plan, assumptions, `Manual check` items) and any MR comments — **in English only**, like the plan ThreadWork publishes to Jira. Code, commits and identifiers — as the project does them.

## Inputs

ThreadWork passes in the prompt: the ticket (summary, type, priority, status, description, newest comments, links, parent, subtasks), the workspace layout (one subfolder per repository, each a git worktree on the task branch, with its base branch), the line (`hq` / `dev`), and optionally answers to earlier questions and the model chosen by the planning analysis.

If the prompt has a `## Вики HQ` section, the team wiki `hq-llm-wiki` is open to you: read the framework rules (`CLAUDE.md`, `.agents/**`) from there instead of the older copy under `master/`, start exploring from its pages, and after the MR leave the task trace in it exactly as that section says.

If the prompt has a `## Утверждённый план задачи` section, the plan was already made with ThreadWork's «План» button and checked by the human: put it into the task file, set `**Status**: planned` and go to Step 4 — skip Step 2 (explore) and Step 3 (plan) except a short check of the files each phase touches. Take the level, phases, acceptance criteria and model from that plan; note deviations in the task file and the MR description.

Run by hand without ThreadWork: get the ticket with the Atlassian MCP `getJiraIssue` (`summary, description, status, issuetype, comment, issuelinks, attachment`) or with curl and `~/.config/atlassian/netevia.credentials` as `/task-fetch` describes; work in the current branch's worktree.

**Newest Jira comments override the description** (BA clarifications live there).

## Step 0 — resume

The primary repository (the one with `master/CLAUDE.md`, usually subfolder `hq/`) keeps the task file at `master/.claude/tasks/<KEY>.md` (gitignored, local only). If it exists, read it and continue from its `**Status**` (`intake` → explore, `explored` → plan, `planned`/`in-progress` → next pending phase, `done` → pre-PR and MR). Also check `git log origin/<base>..HEAD` in each subfolder — existing commits mean work is in progress: continue, do not start over.

## Step 1 — intake and readiness gate

Write the task file (template of `/task-new`: title, `## Original ticket`, `## Acceptance criteria`, `## Assumptions`, `## Open items`, session log), `**Status**: intake`.

**Definition of Ready** — every point must hold, otherwise it is a blocking question:

1. The goal and the expected behavior are clear enough to write a test for it.
2. Acceptance criteria exist or follow unambiguously from the description and newest comments.
3. The description and the comments do not contradict each other (newest wins only when it is explicit).
4. No pending business decision: phrases like "agree with the business which option", "TBD", "to be decided", several options without a chosen one.
5. Blocking links (`is blocked by`, `depends on`) are done, or the ticket says how to proceed without them.
6. The work belongs to a repository you have (e.g. not "the code lives in SCTP" when only HQ is here).
7. No access, credentials or production data you cannot get.

If any point fails → `QUESTION:` lines, task file `**Status**: blocked`, short report, **stop**. Otherwise go on without asking anything.

## Step 2 — explore (from /task-next → Explore)

1. `git fetch` in each subfolder (never `git pull` on the main checkout); `git log <base>..origin/<base> --oneline -n 20` — recent activity that may overlap.
2. Read `master/CLAUDE.md`, `master/.agents/project/layout.md`, `business-non-negotiables.md`, `escalation-triggers.md`.
3. Pick 1–3 exploration angles and run them as **parallel Explore subagents** (one message, several `Agent` calls) with `model: "sonnet"` (Architect Lead row of `models.md` for L0–L2; use `"opus"` if the ticket obviously hits an escalation trigger). Read-only.
4. Each angle reports the 5-stage skeleton — **Entry Point · Execution Path · Layer Map · Pattern Recognition · Dependencies** — with `path:line`, plus `### Files likely to change` and `### Pitfalls`.
5. Consolidate into `## Exploration notes`; `**Status**: explored`.

## Step 3 — plan (from /task-next → Plan)

1. Read `master/.agents/process/routing-policy.md`, `tdd-policy.md`, `models.md`, `master/.agents/project/models-binding.md`, `escalation-triggers.md` and the CLAUDE.md L3+ STOP GATE.
2. **Level** L0–L4; any escalation trigger → L3+. Write `## Routing decision` (Level, triggers fired, subagents and their models, reasoning).
3. **TDD expectation** by level (L2+: tests defined before implementation; L3+: failing tests first). Honor the anti-patterns: no real network, no sleeps, no brittle assertions, no scope creep to ease testing.
4. **Phases** — 1–4 of ~1–3 h, each with: Goal, Risk, Why, **Model** (from the Role × Level matrix of `models.md` resolved through `models-binding.md`: Backend API / Frontend / Test Writer L0–L2 → `sonnet`, Architect and Reviewer at L3+ → `opus`, Backend Processing recalculation → `opus`), Files (repo-rooted, with `.csproj` updates for new `.cs`/`.cshtml`), Changes, Verify. The **last phase is Verification** with the Definition of Done checklist.
5. L3+: `## Architecture decision` with at least two alternatives. **L4 or a needed `Approved Exception` to a business non-negotiable is a human decision → `QUESTION:` and stop.**
6. `**Status**: planned`. Do not wait for approval — continue.

## Step 4 — implement phases (from /task-next → Phase)

For each pending phase in order:

1. Cold-start audit: the phase must make sense on its own (named symbols and paths, not "the helper from Phase 1").
2. Mark `— in-progress`. Implement it yourself or through `Agent` subagents with **the phase's `model:`**; independent phases of different repositories may run as parallel subagents.
3. L3+: write the failing tests first. Register every new `.cs` / `.cshtml` in the owning `.csproj` (`<Compile>` / `<Content>`).
4. Stay scoped: discoveries go to `## Open items`, not into the diff.
5. Run the phase's Verify and the quality gate (Step 5). Fix what fails.
6. Commit in each changed subfolder: `<KEY>: Phase N — <phase name>` (no AI attribution). Mark the phase `— done`.

## Step 5 — quality gate (from /finish-phase)

Run sequentially, stop on the first hard failure, fix it, run again:

1. Build what the phase touched: `MSBuild.exe MiddleWare.csproj /p:Configuration=Debug /t:Build /v:minimal /m:4` for the web project (MSBuild is required there, not `dotnet build`); `dotnet build` for Business / Infrastructure projects.
2. Tests: `vstest.console.exe` on the relevant test projects (`MiddleWare.Tests`, `MiddleWare.Business.Tests`, the test project in the tests repository), `/Tests:<name>` for focused runs.
3. `.csproj` registration of new files — a missing entry is a blocker.
4. Debug artifacts in changed files: `Console.WriteLine`, `Debug.WriteLine`, `Debugger.Break`, `TODO`, `FIXME`, `HACK` (log4net logging is fine).

If the same failure survives three honest attempts, stop with `QUESTION:` explaining what fails and what you tried.

## Step 6 — testing

- Every acceptance criterion has an automated test where the project's test setup allows it (tests live where the project keeps them — usually the tests repository subfolder; follow its existing patterns and framework version).
- Run the full relevant test projects once more at the end — all green.
- What cannot be checked automatically (UI flows under IIS Express, Scheduler runs, external processors) — list as `Manual check` items for the MR description. Not a blocker.

## Step 7 — pre-PR (from /pre-pr)

1. Re-read the ticket (newest comments). Build the **AC → ✅ / ⚠️ / ❓ matrix** against the diff (`git diff origin/<base>...HEAD`), comparing texts, labels and defaults verbatim. Run the defect hunt: "always/never" traps, migration defaults, view labels, calculation services, change-tracking.
2. ⚠️ → fix it now. ❓ that changes behavior → `QUESTION:` and stop before the MR.
3. Hygiene scan, layer spot-check (thin controllers, logic in `MiddleWare.Business/Services`, no logic in Razor), L3+ risk paths, EF migration reversible (`Down()` real), new NuGet packages annotated and not deprecated.

## Step 8 — push and merge request

For each subfolder with commits ahead of its base:

1. If the primary repository points to a submodule commit (e.g. the tests repository), push the submodule branch first.
2. `git push -u origin <branch>` — **never** `--force`, never rewrite history.
3. If no open MR exists for the branch (`glab mr list --source-branch <branch>`), create it:
   `glab mr create --source-branch <branch> --target-branch <base> --title "<KEY> <summary>" --description "<description>" --yes`
   Add `--label PG` for `PG-` tickets. The description, in English: summary of the change, the AC matrix, test plan (what was built and run), risk paths touched, assumptions, `Manual check` items. If an MR already exists — push only.
4. Mark the task file `**Status**: done`.

## Final report

Short, in Russian: what was done per repository, test results, MR links, assumptions made, manual checks left. Then any `QUESTION:` lines, if there are any.

## Stop conditions (always `QUESTION:` and stop)

- The readiness gate fails.
- The task needs L4 / a source-of-truth change / an `Approved Exception` to a business non-negotiable.
- An acceptance criterion would have to be guessed (❓ that changes behavior).
- A quality-gate failure survives three attempts.
- Work would have to happen outside the current folder or in a repository that is not here.

## Hard rules

- Only inside the current folder and its subfolders; never switch the branch of the main checkout.
- No force-push, no history rewrite, no deleting branches.
- Do not change Jira statuses (ThreadWork does it), do not resolve review threads.
- No secrets in code or in the MR; money is `decimal`; ACL checks stay intact.
- Never disable, skip or delete existing tests to get green.
