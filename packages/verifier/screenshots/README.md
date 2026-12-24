# Verifier screenshots

Takes screenshots of a project's app, using the project's `.factory/screenshots.ts` to seed the database, start the app and sign people in. Factory installs no Playwright; each command loads it from the project. Run every command from the project's root.

`do-repo-setup` copies the commands into a project with Playwright, to `scripts/factory-verifier-screenshots/`, and writes a starter config from [starter/screenshots.ts](starter/screenshots.ts) when the project has none.

- `run.ts [article.md ...]` takes every screenshot in the project's Help articles, or only in the articles named.
- `shot.ts` takes one-off screenshots outside any article, such as PR evidence.
- `upload.ts` uploads PNG files for a PR and prints the Evidence comment that shows them.

## shot

```sh
node scripts/factory-verifier-screenshots/shot.ts \
  --page /absences --as alice --out /tmp/evidence/absences.png \
  --page /absences --viewport mobile --click 'button "New absence"' --wait 'dialog "New absence"' --out /tmp/evidence/new-absence.png
```

Each `--page` starts a new shot, and the flags after it belong to that shot. `--out` is required. `--as` defaults to the config's `defaultPerson`; `--as nobody` stays signed out. `--click` and `--wait` take a role and a quoted name and can repeat. `--viewport` is `desktop` (the default) or `mobile`. All the shots in one command share one seed and one app start, and the app stops afterward.

## upload

```sh
node scripts/factory-verifier-screenshots/upload.ts --issue ABC-123 --pr 45 \
  --page /absences --as alice /tmp/evidence/absences.png \
  /tmp/evidence/new-absence.png
```

It uploads each file to `<owner>/<name>/<issue>/pr-<n>/<sha>/<file>.png` in the bucket, where `<owner>/<name>` is the checkout's `origin` and `<sha>` is the full `HEAD` commit. `--page` and `--as` label only the file that follows them. It then prints the Evidence comment Markdown: a dated line naming the commit, then each image under its label.

It refuses a tree with uncommitted or untracked changes, since the path names a commit, so write the images outside the checkout or to a gitignored folder. It uploads with `wrangler r2 object put --remote` and the machine's Wrangler sign-in, using the Wrangler installed at the repo root, in a workspace package such as `apps/web`, or on `PATH`, in that order. With none installed, it runs `npx wrangler` from your home folder, so the repo's pinned Node can't stop it. If an upload fails, it exits non-zero and prints no Markdown.

Two environment variables point it at a bucket. With either one unset, it exits non-zero and says screenshots are off:

- `FACTORY_EVIDENCE_BUCKET`: the R2 bucket's name.
- `FACTORY_EVIDENCE_URL`: the bucket's public base URL, such as `https://evidence.example.com`.
