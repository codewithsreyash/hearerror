# Contributing to HearError

Thanks for your interest in improving HearError. This guide explains how to contribute code, docs, and ideas in a way that is easy to review and merge.

## Ways to contribute

- Report bugs.
- Suggest features or UX improvements.
- Improve documentation.
- Submit fixes and enhancements.

## Before opening an issue

- Check existing issues and pull requests to avoid duplicates.
- Include clear reproduction steps for bugs.
- Add your OS, VS Code version, and HearError version when relevant.

## Development setup

1. Fork this repository and clone your fork.
2. Install dependencies:
   - `npm install`
3. Build and watch during development:
   - `npm run watch`
4. Open the project in VS Code and press `F5` to start an Extension Development Host.

## Helpful scripts

- `npm run check-types`: TypeScript type checks.
- `npm run lint`: ESLint checks for `src/`.
- `npm run compile`: Type check + lint + production build.
- `npm run test`: Run extension tests.
- `npm run package`: Build the production bundle used for publishing.

## Pull request expectations

- Keep pull requests focused and small when possible.
- Add or update tests for behavior changes.
- Update docs when changing behavior or user-facing text.
- Update `CHANGELOG.md` for notable user-facing changes.
- Run these before opening a PR:
  - `npm run check-types`
  - `npm run lint`
  - `npm run test`

## Commit guidance

- Use clear commit messages in the imperative mood (example: `fix terminal fallback detection`).
- Avoid committing generated artifacts (`dist/`, `.vsix`) unless the change is specifically about release packaging.

## Review process

- A maintainer reviews the PR and may request changes.
- Once approved and checks pass, the PR can be merged.

## Questions

If you are unsure about an approach, open an issue first so we can align before larger changes.
