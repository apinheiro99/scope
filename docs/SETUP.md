# Setup guide

From a fresh `sudo ./install.sh` to a SCOPE that works for you. Commands run on the server.

[1. Check](#1-check-the-installation) · [2. Profile](#2-describe-yourself) · [3. CV](#3-add-your-cv) · [4. Sources](#4-choose-what-to-scan) · [5. Workers](#5-turn-the-workers-on) · [6. AI tool](#6-choose-the-ai-tool) · [7. Every day](#7-everyday-use) · [8. Update](#8-update) · [9. Backup](#9-back-up-and-restore) · [Problems](#problems)

Steps 1 to 5 need no account and no key. Step 6, [Gmail](GMAIL.md) and [ChatGPT](CHATGPT.md) are optional.

## 1. Check the installation

```bash
sudo docker ps                                  # scope and scope-postgres: healthy
sudo docker exec scope supervisorctl status     # every process: RUNNING
curl -fsS http://127.0.0.1:8830/build.txt; echo # the panel answers
curl -fsS http://127.0.0.1:8831/health; echo    # the MCP server answers
```

Open `http://<server>:8830`, the address that the installer printed.

### Opening the panel under another name

As a protection against hostile web pages, the panel answers only to host names it knows. The installer registers the server's name and first IP address. To add another name (a VPN address, a reverse proxy):

1. Edit `/projects/scope-private/.env` as root and add the name to `SCOPE_WEB_HOSTS`, separated by a comma, without `http://` or port.
2. Run `sudo ./install.sh` again.

The panel has **no login screen**: whoever can open it can use it. Keep it on a trusted network, a VPN, or behind a proxy that asks for a login.

## 2. Describe yourself

Your files live in `/projects/scope-private/personal`:

| File | Holds |
|---|---|
| `config/profile.yml` | contact, target roles, narrative, compensation, location, work authorization |
| `portals.yml` | what to scan for, and where |
| `cv.md` | the active resume, in Markdown |
| `modes/` | your adjustments to the instructions that the AI tool follows |

The installer creates `profile.yml` with a fictitious person. Replace the values:

```bash
sudo nano /projects/scope-private/personal/config/profile.yml
```

The fields that matter most:

- `candidate`: name, contact and links. They go on the generated CVs.
- `target_roles.primary`: the job titles you want.
- `location`: country, city, `authorized_in` (where you may already work) and `needs_sponsorship`.
- `compensation`: target range, currency and minimum.
- `narrative`: headline, strengths and proof points with real numbers.
- `language.output`: the language of reports and documents, such as `en`.
- `spend_tier`: `economy`, `standard` or `premium`, the level of AI model used for evaluations.

If you connect an AI tool first ([step 6](#6-choose-the-ai-tool)), the panel offers **Set me up with the assistant**, which asks questions and writes these files for you.

## 3. Add your CV

Open **CV** in the panel, choose **Add resume** and paste the text or drop a `.md` or `.txt` file. PDF and Word files need a connected AI tool. Review and save.

You can keep one resume per kind of job. The **active** one decides the match percentage of every posting; **Make active** switches it and the postings are matched again. Use plain names for skills ("PostgreSQL", "Kubernetes"): the ranking looks for them.

## 4. Choose what to scan

Start from the example, which already lists many companies and boards:

```bash
sudo install -m 640 app/templates/portals.example.yml /projects/scope-private/personal/portals.yml
sudo nano /projects/scope-private/personal/portals.yml
```

- **`title_filter.positive`**: replace it with words from the titles you want. Upper or lower case does not matter. `"director + engineering"` requires both words, in any order. A title that matches nothing here is dropped, so start broad.
- **`location_filter`**: commented out in the example, which means every location passes. Uncomment it to restrict.
- **`tracked_companies`**: each one needs `careers_url`. Set `enabled: false` on those you do not want.

```yaml
title_filter:
  positive:
    - "platform engineer"
    - "director + engineering"

tracked_companies:
  - name: Example Company
    careers_url: https://job-boards.greenhouse.io/examplecompany
    enabled: true
```

Check the file after each change:

```bash
sudo docker exec scope npm run validate:portals
```

**Explore > Portals** has a health check that finds companies whose careers link stopped working. **Observability > Onboarding** follows the sites that SCOPE is learning to read.

## 5. Turn the workers on

A new installation starts with every scheduled worker **off**. Open **Observability > Overview** and use the switch in each row of **Workers**. Click a schedule to change it.

| Worker | Default schedule | Turn it on when |
|---|---|---|
| Source scan | every 6 hours | `portals.yml` is ready |
| Ranking | every 10 minutes | the CV is saved |
| Source discovery | daily | you want SCOPE to propose new sources |
| Email intake | every 10 minutes, day and night | [Gmail is connected](GMAIL.md) |

The same table shows the last success and the next run. **Stop all** ends the work in hand and pauses everything; **Start all** brings back what was on.

## 6. Choose the AI tool

Collecting and ranking need no AI. Written evaluations, tailored CVs, research and the assistant use a tool that you already have, with your own account. Choose it in **Config > AI tool**.

| Tool | How to connect it |
|---|---|
| **ChatGPT** | Through a private tunnel: [Connect ChatGPT](CHATGPT.md) |
| **Claude Code** | In the image. Sign in once, below. It supports the most features: live progress, applying and AI search |
| **Codex** | In the image. Sign in once, below |

```bash
sudo docker exec -it scope claude                       # follow the sign-in, then type /exit
sudo docker exec -it scope codex login --device-auth    # open the link on any device and enter the code
```

For Codex, device sign-in may first have to be allowed in the security settings of your ChatGPT account.

Sign-ins are kept in `/projects/scope-private/agents` and survive updates. The panel also recognizes GitHub Copilot CLI, but the image does not include it.

Requested work waits in **Queue** and runs one job at a time, in order. Claude Code and Codex start by themselves. With ChatGPT selected, nothing runs until you tell it: *"there is work for you in SCOPE"*.

## 7. Everyday use

- **Today**: what needs you now, and the state of the systems.
- **Pipeline**: new postings wait in **Inbox** for your decision; the other tabs follow each application, and **Follow-ups** says whom to write to.
- **Explore**: search for openings yourself, and check the companies you watch.
- **Queue**: work for the AI tool.
- **Browser**: SCOPE's own Chrome. Sign in to a site here and the session stays. The assistant can use the same window; it waits while you are using it.
- **Observability** and **Logs**: what ran, what failed and why.

SCOPE can read an application form and prefill it from your CV, but **you** review and submit. The form reader does not share the sign-ins of the Browser page yet.

```bash
sudo docker logs --tail 100 scope     # output of all processes
sudo docker restart scope             # restart SCOPE
sudo docker stop scope scope-postgres # stop everything
sudo docker start scope-postgres scope
```

If the ChatGPT tunnel is installed, `scope-tunnel` is a third container that can be started and stopped in the same way.

## 8. Update

The public repository publishes each release as a **single commit that replaces the previous one**, so updating means a fresh clone; `git pull` does not work. Make a backup first ([below](#9-back-up-and-restore)). The code folder holds nothing of yours, so move it aside and clone again:

```bash
mv scope scope-previous
git clone https://github.com/apinheiro99/scope scope
cd scope && sudo ./install.sh
```

Run the first command from the folder that contains `scope`. Settings, sign-ins and data are kept.

## 9. Back up and restore

**The database**: **Config > Database backup & restore** makes a daily backup and verifies it. You can make one at any time and restore from the list. A restore replaces everything saved after that backup; SCOPE makes a rescue copy first.

**The whole installation**: everything is in `/projects/scope-private`, including the key that opens the stored credentials. Copy it while SCOPE is stopped, and keep the copy somewhere safe because it contains secrets:

```bash
sudo docker stop scope scope-postgres
sudo tar -C /projects -czpf /root/scope-backup.tar.gz scope-private
sudo docker start scope-postgres scope
```

To move to another server, unpack it in `/projects` as root (`sudo tar -C /projects -xzpf scope-backup.tar.gz`), correct `SCOPE_WEB_HOSTS` in `.env`, and run `sudo ./install.sh`. The sign-ins of the Browser page are in `/projects/scope-private-browser`, left out on purpose: sign in again on the new server.

## Problems

| Symptom | What to do |
|---|---|
| The page opens but shows no data, or requests are refused | You are using a name that SCOPE does not know: [add it](#opening-the-panel-under-another-name) |
| `scope` is not healthy | `sudo docker exec scope supervisorctl status`, then `sudo docker logs --tail 200 scope` |
| Port already in use | Stop the other program that uses `8830` or `8831`, then run the installer again |
| Installer says "this host is managed by the pipeline" | SCOPE was put there by a CI/CD deploy; update it there |
| No postings | Is the source scan on? Does `portals.yml` pass validation? Is the title filter too narrow? See **Observability > Health** |
| Postings without a percentage | Is ranking on, and is there an active resume? "Not enough data" means that the posting states too few requirements |
| No email arrives | [Gmail problems](GMAIL.md#problems) |
