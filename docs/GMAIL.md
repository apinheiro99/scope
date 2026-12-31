# Connect Gmail

SCOPE can read the job alerts that arrive in your Gmail and turn them into postings. This is optional and takes about 15 minutes, once.

You create a small "app" in **your own** Google Cloud account. Nobody else is involved: the permission goes from your Google account to your server.

> The Google console changes its labels from time to time. If a name below is different, look for the closest one. Google's own pages: [manage the app audience](https://support.google.com/cloud/answer/15549945) and [Gmail API quickstart](https://developers.google.com/workspace/gmail/api/quickstart/nodejs).

## What SCOPE does with your mail

- It asks for one permission, `gmail.modify`. Google describes it as reading, composing and sending. SCOPE only reads messages and changes their labels.
- It **never** sends, deletes, or marks a message as read.
- It looks at mail under the labels `Jobs` and `Career`, at senders known for job alerts, and at subjects that mention jobs. Spam and Trash are left out.
- Messages with openings move to the label `Scope/Vagas` ("openings"), and automated ones without any to `Scope/Sem vaga` ("no opening"). Mail written by people stays in the inbox.
- The credentials are stored encrypted on your server.

## 1. Create the Google project

1. Open [console.cloud.google.com](https://console.cloud.google.com/) with the Google account whose mail SCOPE will read.
2. Open the project selector at the top, choose **New project**, name it (for example `scope-mail`) and create it. Make sure it is the selected project.
3. Go to **APIs & Services > Library**, search for **Gmail API** and click **Enable**.

## 2. Configure the consent screen

1. Go to **Google Auth platform** (also shown as *OAuth consent screen*) and click **Get started**.
2. **App information**: any name, for example `SCOPE`, and your email as the support address.
3. **Audience** decides how long the access lasts:

| Audience | Who can use it | Does it expire? |
|---|---|---|
| **Personal** *(choose this if you see it)* | only the account that created the project | no weekly expiry |
| **Internal** | only for Google Workspace accounts of the same organization | no weekly expiry |
| **External**, status *Testing* | the test users you list | **yes, every 7 days** |
| **External**, *In production* | anyone, with an "unverified app" warning | no weekly expiry |

   Google asks this when you configure a new project, and **Personal** cannot be chosen later for a project that started with another audience. Create a new project if needed.

4. If you chose **External**: open **Audience > Test users > Add users** and add your own address. To avoid renewing each week you can use **Publish app** on the same page. For your own use you do not need Google's verification; you will see a warning when you authorize.
5. Fill in the contact email, accept the policy and finish.

A Workspace account may also need its administrator to allow the app.

## 3. Create the client

1. Go to **Google Auth platform > Clients > Create client**.
2. **Application type: Desktop app**. Other types do not work with SCOPE.
3. Name it, create it and **download the JSON file**. Google may not show the secret again later.

Treat that file as a password: do not commit it, email it or paste it into a chat, including a chat with an AI agent.

## 4. Give the client to SCOPE

Copy the file to the server, for example from your computer:

```bash
scp client_secret.json <user>@<server>:
```

On the server, import it, check, and delete the copies:

```bash
sudo docker exec -i scope npm run gmail:oauth-setup -- client < client_secret.json
sudo docker exec scope npm run gmail:oauth-setup -- status
rm client_secret.json
```

The status must say that the OAuth client is configured. It never prints a secret.

## 5. Authorize

1. In the panel open **Config > Gmail access** and click **Authorize Gmail again** (the button has this name the first time too).
2. Click **Open Google authorization**. A new tab opens.
3. Choose your account and allow the access. If Google says that it has not verified the app, that is your own app: **Advanced**, then continue.
4. The browser then goes to an address that starts with `http://localhost` and **the page does not load. This is expected.** Copy the complete address from the address bar.
5. Go back to SCOPE, paste it and click **Complete renewal**.

The link is valid for 10 minutes and works once. If it expires, start again. Do not share the copied address.

## 6. Turn it on and check

1. In **Observability > Overview**, turn on the email intake. It runs every 10 minutes, day and night; click the schedule to change it.
2. After the next run, **Observability > Health** shows the email intake with a recent success.
3. In Gmail, the messages that were read now have a `Scope/...` label.

**Tip:** make a Gmail filter that gives your job alerts the label `Jobs`. SCOPE trusts everything under that label, including sublabels such as `Jobs/LinkedIn`.

## When the access expires

Google can end the access: after 7 days for an **External** app in *Testing*, after a password change, after six months without use, or when you remove it from your account.

The email intake then fails and **Observability > Health** shows **Renew email access**. Click it and repeat [step 5](#5-authorize). The client from steps 1 to 4 is still valid, and mail that arrived in the meantime is read afterwards.

If this happens every week, the project is *External* and in *Testing*: see the table in [step 2](#2-configure-the-consent-screen).

## Disconnect

Turn the email intake off in the panel, then remove the app from your [Google account connections](https://myaccount.google.com/connections). You can also delete the project in the Google console.

## Problems

| Message or symptom | Cause and solution |
|---|---|
| SCOPE says that the client is not configured | Repeat [step 4](#4-give-the-client-to-scope); check that the type is **Desktop app** |
| `access_denied`, or "app is being tested" | Your address is not a test user: step 2, item 4 |
| `redirect_uri_mismatch` | The client is not a **Desktop app**: create another |
| "Gmail API has not been used in project..." | Enable the Gmail API (step 1) in the **same** project as the client and wait a few minutes |
| The address is refused | It is old, incomplete or already used: start again from the button |
| Authorized, but nothing arrives | Is the worker on? Is the time inside its schedule? Do the messages match "What SCOPE does with your mail"? |
