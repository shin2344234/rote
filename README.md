# Rote

Rote is a Chrome extension that reads your resume in your browser and fills out job applications on pretty much any site. Scanning and filling don't use AI or a server. What goes on the job form is all that leaves your browser, unless you turn on AI review and click its button. The panel also asks GitHub for the newest release number every few hours, and that request holds nothing from your profile.

If you want AI help with the questions Rote can't answer, you can connect Claude Code or Codex through the bridge, use an API key, or run a model on your own computer. Whichever you pick gets your whole profile and saved answers when you click the review button.

Rote's free. If it helps you get hired, you can [buy me a coffee](https://buymeacoffee.com/SethWalker234).

## Install

It'll be in the Chrome Web Store eventually. For now, install it from a release:

1. Download `rote-<version>.zip` from the [latest release](https://github.com/shin2344234/rote/releases/latest) and unzip it somewhere you will keep it.
2. Open `chrome://extensions` and turn on Developer mode.
3. Click Load unpacked and pick the unzipped folder.

Or let PowerShell do the download. This fetches the latest release, checks it against the checksum GitHub publishes, unpacks it to `%LOCALAPPDATA%\Rote\extension` and copies that path to the clipboard. Chrome does not let a script add an extension or open `chrome://extensions`, so the script opens a page on the Rote site with the last steps, in the Chrome profile that has Rote or else the one used last. You type `chrome://extensions`, click Load unpacked and paste the path.

```powershell
irm https://raw.githubusercontent.com/shin2344234/rote/main/install.ps1 | iex
```

That command runs a script straight from the internet. To read it first, download [`install.ps1`](install.ps1) and run it yourself.

Run the same command again to update. It reads the installed version and stops if that is already the latest, so `-Force` is there to unpack again anyway. An update rewrites the files in place and removes ones the new release dropped. The folder stays the same, so Chrome keeps the extension ID and your saved profile, and you only click the reload icon on the Rote card. If the bridge is in the Rote folder, the update replaces and re-registers it too. The script refuses to write into a folder that holds anything other than an earlier copy of Rote.

The version at the bottom right of the side panel links to the update steps, and "Please update" shows next to it when a newer release is out.

To update by hand, unzip the new release over the same folder and click the reload icon on the extension's card. Your profile and saved answers stay in the browser.

### Without the bridge

Install with either method above and stop there. Scanning and filling use no AI and need nothing else. The AI review also works without the bridge through an API key or a local model. Pick one under AI review in Profile and logs.

### With the bridge

The bridge lets the AI review use the Claude Code or Codex already on your PC, under that tool's sign-in and plan. It needs Windows and Claude Code or Codex installed and signed in. The bridge itself is a PowerShell script that runs in the Windows PowerShell 5.1 every Windows 10 and 11 PC has, so there is nothing else to install. Claude Code has to come from its native installer, since the bridge won't start the `claude.cmd` that npm installs. Codex from npm works, because its package carries a native `codex.exe`.

If you use the PowerShell install, run this form of the command in place of the one above. It unpacks the bridge and registers it with Chrome for the current Windows user. If Rote is already loaded, click the reload icon on its card afterwards.

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/shin2344234/rote/main/install.ps1))) -WithBridge
```

A downloaded copy takes the same switch, as in `.\install.ps1 -WithBridge`.

If you installed from the zip, download `rote-bridge-<version>.zip` from the same release and unzip it. Under AI review in Profile and logs, set Connection to Claude Code on this PC or Codex on this PC. The page shows a setup command with your extension's ID filled in. Copy it, paste it into PowerShell in the unzipped folder, and click Check again.

The registration depends on the folder Rote loads from, so run the script or the setup command again if you move that folder.

## Use

Click the toolbar icon to open the side panel, then Profile and logs. Add a PDF, DOCX or TXT resume, correct the parsed data, fill in the answers a resume can't provide, and click Save profile.

After updating the extension, click Reparse next to a saved resume to run the new parser on the stored file. The result loads into the form and overwrites what the parser finds, including your edits to those fields. Nothing is saved until you click Save profile. A field the new parser no longer finds keeps its saved value. If the resume gives only years, Rote keeps the months already saved for the same employer or school and year, or takes them from your other saved resumes. Scan page does the same for a profile that has only years, and saves the months it finds.

On an application page, click Scan page, then Fill form. Green means it's confident. Amber means double-check it. The panel lists what's left for you to do. On multi-step forms, scan again on each step.

The tool never clicks submit, never solves a CAPTCHA, and never stores or fills SSNs, dates of birth, passwords or bank details. Single checkboxes stay untouched because they are usually consent statements.

### Teaching Rote your answers

After you fix a field Rote filled, or fill one it left for you, click Save my edits. The panel reads the fields back from the page and lists each one you changed, with what Rote filled and what you entered. Save to profile updates a plain profile field such as your last name or headline, so every site gets the new value. Everything else, including any question with a list of choices, goes to the answer bank under the question's wording. Skip leaves one out, and Save all keeps the whole list. Work and education rows aren't listed, because their labels repeat for every job and a saved answer couldn't tell them apart.

When a later form asks a question in exactly the words of a saved answer, Rote fills it on its own and marks it Check. A question worded only close to a saved one gets the answer as a suggestion, and Use saved answer puts it on the page.

### Profiles

Profiles keep separate details for different kinds of jobs, such as a frontend resume and a support resume. Under Profiles in Profile and logs, New profile from this one copies the profile you are editing. Give it a name, edit its details and history, and pick its resume. Once there are two profiles, the side panel shows a Profile list above the resume. Picking one there switches the resume too, and you scan again to fill with it. The answer bank is shared by every profile.

### Applications

Each page Rote fills goes on the Applications page, which the Applications button at the top of the side panel opens. Each entry has the page title, site, date, resume and profile. Filling the same page again, or the next step of the same form, counts as the same application. Rote never submits, so every entry starts as Filled, not sent, and you set the status yourself: Applied, Interviewing, Offer, Rejected or Withdrawn. You can add a note to each one, and the buttons above the list show one status at a time. Export CSV downloads the list for a spreadsheet. The list stays in this browser and leaves it only in a file you export.

## AI review

The review works with Claude, with other hosted providers, and with a model running on this PC. The button and the messages name whichever one you picked, so the examples below say Claude. Until you connect one, the side panel hides the AI buttons and shows a Connect an AI tool link instead, which opens this section of Profile and logs.

Review missed with Claude sends the fields the tool could not answer to Claude, along with your whole profile and answer bank. Claude answers only from that data. Each answer goes onto the page, then waits in the side panel. Edit it if it is wrong, then click Save answer to keep it in the answer bank or Use without saving to keep it for this application only.

Open-ended questions in the Needs you list get a Draft reply with Claude button. Each click sends that one question, your profile, your answer bank and the page title, and the draft goes through the same approval. Claude writes the draft only from your data, so a question about motives may come back partial or empty.

SSN, date of birth and bank fields, file uploads, lone checkboxes and fields that already hold a value are never sent.

Pick the connection under Profile and logs. An Anthropic API key bills your API account, and the key is stored unencrypted in this Chrome profile. Claude Code on this PC uses your Claude Code sign-in and counts against that plan. It needs Windows and one setup command run from the unzipped `rote-bridge` download, unless the install script already did that with `-WithBridge`.

When you pick Claude Code on this PC or Codex on this PC, the page checks the PC and says whether the bridge and each tool are there. If the bridge is missing, it shows the setup command with your extension's ID filled in and a button that copies it. Paste it into PowerShell, then click Check again. Running `bridge\install.ps1 -Uninstall` removes the registration.

Each API key box has a link to the page where that provider issues keys. A pasted key is checked at once, and the check generates no text.

### OpenAI and Codex

OpenAI API key works like the Anthropic key. Enter the key, click Test connection to list the models, pick one and save. Requests bill your OpenAI account.

Codex on this PC runs the Codex CLI through the same bridge as Claude Code, so the one setup command above covers both. It uses your Codex sign-in and counts against that plan. The Model box is optional, and an empty box leaves the choice to Codex. Each request runs in an empty temporary folder with a read-only sandbox and without your Codex config, rules or MCP servers.

### Other providers and local models

Choose Other provider or local model as the connection, then pick a provider. The hosted presets are OpenAI, Google Gemini, OpenRouter, Groq, Mistral, DeepSeek, xAI and Together AI. Each needs its own API key, stored unencrypted in this Chrome profile, and each bills your account with that provider. Your whole profile goes to that provider when you click Review.

The local presets are Ollama, LM Studio and llama.cpp. They need no key, and the profile stays on this PC. Start the server first. Ollama refuses requests from extensions until you set the `OLLAMA_ORIGINS` environment variable to `chrome-extension://*` and restart it. LM Studio needs CORS turned on in its server settings.

OpenRouter also has a Sign in with OpenRouter button. It opens openrouter.ai, where you approve Rote, and OpenRouter creates a key for the extension. No key is copied by hand, and requests bill your OpenRouter credits. The model starts as `openrouter/auto`, which lets OpenRouter choose, and you can change it.

Custom server takes any base URL that accepts the OpenAI chat completions format, such as vLLM, Jan or a LiteLLM proxy.

Test connection lists the server's models without generating text. Pick one in the Model box and click Save. Small local models answer less reliably than the hosted ones, so check their answers with more care.

## Debugging from logs

Profile and logs has an Export JSONL button. Every scan writes one `field.matched`, `field.unmatched` or `field.blocked` entry per field, with its label, name, id, DOM path, option list, top candidate keys and scores. Every fill writes a `field.result`. Entries from one run share a `runId`.

Values are redacted unless Debug logging is on, which turns itself off after 30 minutes. Exports made during debug logging contain personal data.

## Bug reports

Report a bug, in the side panel and under Profile and logs, sends a description and the log to `https://rote.walker-computers.com/report`. Preview report shows everything first. The report holds the description, an optional contact address, the extension and browser versions, the page host, the AI connection and model name, and the newest 3,000 log entries. Every entry is redacted again before it goes, so entries written during debug logging lose their personal values too. No resume, profile or saved answer is included.

The relay in `relay/` is a small Node server. It commits the zip to `reports/` in a private GitHub repo and opens an issue that links to it. It also serves the home and privacy pages. It refuses reports over 1.5 MB and more than five a minute from one address.

The relay also keeps daily totals for `/download`, `/download-bridge` and the two pages the install script opens, `/next/load` after a fresh install and `/next/reload` after an update. Each hit adds one to that day's number in `/data/counts.json`, which lives in the `data` volume. It stores no address, user agent or cookie, and it skips HEAD requests and user agents that look like crawlers or link previews. Read the totals with `docker exec rote-relay cat /data/counts.json`.

To host your own, change `REPORT_URL` in `src/shared/report.ts` and `CALLBACK_URL` in `src/shared/openrouter.ts` to your domain. Copy `relay/.env.example` to `relay/.env` and fill in a private repo, a fine-grained GitHub token for that one repo with read and write access to Contents and Issues, and the Docker network your reverse proxy or tunnel is on. The container publishes no port, so the proxy reaches it at `http://rote-relay:8787`. Then run this in `relay/`:

```bash
docker compose up -d --build
```

To keep it current without logging in to the host, add it to Portainer as a stack from this repository instead. Use `relay/compose.yaml` as the Compose path, enter `GITHUB_REPO`, `GITHUB_TOKEN` and `PROXY_NETWORK` as the stack's environment variables, and turn on automatic updates with polling. The service sets `pull_policy: build`, so each time main changes Portainer rebuilds the image from the new commit and restarts the relay. A commit that leaves `relay/` alone builds the same image from cache, and the running container is left alone. The `data` volume and its counts carry over.

Portainer 2.44 and 2.45 have a bug ([portainer/portainer#13258](https://github.com/portainer/portainer/issues/13258)) where a stack created or edited through the stacks API shows a polling interval but never polls. The interval now lives on the stack's git source, and the stacks API doesn't write it. If commits stop deploying, find the source with `GET /api/gitops/sources` and set it with `PUT /api/gitops/sources/{id}` and the body `{"interval":"5m"}`. Saving the stack's git settings in the Portainer UI can clear it again.

To teach it a new field, add a phrase to the matching entry in `src/engine/catalog.ts`, or add a new entry. The matcher, profile form and gap report all read that table.

## Layout

| Path | Contents |
| --- | --- |
| `src/parser` | PDF and DOCX text extraction and the rule-based resume parser |
| `src/engine` | Field catalog, scoring, option picking, fill plan |
| `src/content` | Page scanner and filler, injected only on Scan |
| `src/ui` | Side panel and options page |
| `src/shared` | Types, IndexedDB storage, logging and redaction, AI providers, bug reports |
| `bridge` | Native messaging host that runs Claude Code or Codex |
| `relay` | Node server that files bug reports and serves the site |

The profile is stored unencrypted in the extension's IndexedDB. Content scripts never read it and receive only the values being filled.

## Build from source

Building needs Node 20 or newer.

```bash
npm install
```

```bash
npm run build
```

Load the `dist` folder with Load unpacked. After a code change, run the build again and click the reload icon on the extension's card.

To make the release downloads, run this. It writes both zips to `release/`.

```bash
npm run package
```

## Tests

```bash
npm test
```

```bash
npm run test:e2e
```

`test:e2e` drives real Chromium against the pages in `tests/fixtures`. To see how detection does on live public Greenhouse, Lever and Ashby forms, set `LIVE_SCAN=1` and run `npx playwright test live-scan`. That run only scans and never fills or uploads.

Put real resumes for manual testing in `test-resumes/`, which git ignores.

## License

MIT. See `LICENSE`.
