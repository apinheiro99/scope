# Connect ChatGPT

With this, ChatGPT can read your postings, evaluate them, write tailored CVs and use SCOPE's browser, with the plan you already have.

ChatGPT runs on the internet and SCOPE on your private network. OpenAI's **Secure MCP Tunnel** joins them: a small program on your server opens an **outbound** connection to OpenAI, so you open no port and publish nothing.

```mermaid
flowchart LR
    GPT["ChatGPT"] --> OAI["OpenAI tunnel service"]
    subgraph Server["Your server"]
        CLIENT["scope-tunnel"] -- "adds the SCOPE token" --> MCP["SCOPE MCP server"]
    end
    CLIENT -- "outbound HTTPS only" --> OAI
```

Official documentation: [Secure MCP Tunnels](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) and [openai/tunnel-client](https://github.com/openai/tunnel-client). OpenAI changes its screens; if a label differs, follow that page.

## What you need

- SCOPE installed and healthy ([Setup, step 1](SETUP.md#1-check-the-installation)).
- A ChatGPT account that can add custom MCP servers, and access to the [OpenAI Platform](https://platform.openai.com/).
- In the Platform organization, the permissions **Tunnels Read + Manage** to create the tunnel and **Tunnels Read + Use** to run it. The owner of an organization can grant them; changes can take 15 minutes to apply.

## 1. Create the tunnel and its key

In the OpenAI Platform:

1. Open the **Tunnels** settings and create a tunnel, for example `scope`.
2. Associate it with the ChatGPT workspace that you will use.
3. Copy the tunnel ID. It looks like `tunnel_<32 letters and digits>`.
4. Create an API key for the program that runs the tunnel, with permission to use tunnels. Copy it; it is shown once.

The key is a password. Do not paste it into a chat, including a chat with an AI agent.

## 2. Prepare the files

SCOPE expects four files in `/projects/scope-private/tunnel`:

| File | Content |
|---|---|
| `tunnel-client` | the program |
| `tunnel-client.yaml` | its configuration, without secrets |
| `api-key` | the key of step 1 |
| `mcp.auth` | the token that SCOPE asks for |

> Run the installer again only after all four exist: it starts the tunnel as soon as it finds the folder.

**The program.** Download the Linux build for your processor (`linux-amd64`) from the Platform tunnel settings or the [latest release](https://github.com/openai/tunnel-client/releases/latest), check it against the published checksums, and unpack it. Then, in the folder that has the `tunnel-client` program:

```bash
sudo install -d -m 700 -o 1000 -g 1000 /projects/scope-private/tunnel
sudo install -m 755 -o 1000 -g 1000 tunnel-client /projects/scope-private/tunnel/tunnel-client
```

If the program in your download has another name, use that name as the first argument of the second command.

**The configuration.** Replace the placeholder with your tunnel ID:

```bash
sudo tee /projects/scope-private/tunnel/tunnel-client.yaml >/dev/null <<'YAML'
config_version: 1
control_plane:
  base_url: https://api.openai.com
  tunnel_id: <your-tunnel-id>
  api_key: >-
    file:/run/scope-tunnel/api-key
mcp:
  server_urls:
    - channel: main
      url: http://mcp:8831/mcp
  extra_headers:
    Authorization: file:/run/scope-tunnel/mcp.auth
  oauth_discovery: disabled
YAML
```

Leave the other lines as they are: `/run/scope-tunnel` is this folder seen from inside the container, and `mcp` is SCOPE's name on the private Docker network.

**The two secrets.** The first command asks for the key without showing it. The second copies the token that the installer generated, without printing it:

```bash
sudo bash -c 'umask 077; read -rsp "OpenAI key: " k; printf %s "$k" > /projects/scope-private/tunnel/api-key; echo'
sudo bash -c 'umask 077; printf "Bearer %s" "$(sed -n s/^SCOPE_MCP_TOKEN=//p /projects/scope-private/.env)" > /projects/scope-private/tunnel/mcp.auth'
sudo chown -R 1000:1000 /projects/scope-private/tunnel
```

## 3. Check and start

Ask the program to check its own configuration:

```bash
sudo docker run --rm --user 1000:1000 --network scope_default \
  -v /projects/scope-private/tunnel:/run/scope-tunnel:ro \
  -v /etc/ssl/certs/ca-certificates.crt:/etc/ssl/certs/ca-certificates.crt:ro \
  node:24-bookworm-slim \
  /run/scope-tunnel/tunnel-client doctor --config /run/scope-tunnel/tunnel-client.yaml --explain
```

When it reports no problem, run the installer from the SCOPE folder. It finds the tunnel folder and adds the container `scope-tunnel`:

```bash
sudo ./install.sh
sudo docker exec scope curl -fsS http://scope-tunnel:8081/readyz; echo
```

In the panel, **Config > AI tool > ChatGPT tunnel** must say **On**.

**Run each tunnel in one place only.** Two servers on the same tunnel would share the requests between two different databases.

## 4. Add SCOPE in ChatGPT

1. In ChatGPT open **Plugins**, click the plus button and choose **Add custom MCP server**. Some accounts show this under *Settings > Connectors*, or ask you to turn on developer mode first.
2. Name it `SCOPE`.
3. In **Connection**, choose **Tunnel** and select yours, or paste the tunnel ID.
4. For authentication choose **none**: the tunnel already adds SCOPE's token on your server.
5. Read the warning, accept and create. ChatGPT lists the tools it found.

## 5. Test it

In a new chat with SCOPE enabled, ask:

> Use SCOPE to tell me which systems are healthy and show my five best postings.

ChatGPT should call the tools and answer with your data. Then choose **ChatGPT tunnel** in **Config > AI tool**, request an evaluation in the panel, and tell ChatGPT:

> There is work for you in SCOPE.

It takes the jobs from **Queue** in order and saves the results. ChatGPT does not wake up by itself: with it selected, nothing runs until you say so.

## What ChatGPT can and cannot do

It can read postings, reports and system state, run the commands that SCOPE allows, and use the panel's browser. It cannot restore a database, grant access to Gmail, fill in a password or submit a form in that browser. The permitted routes are in [`route-exposure.ts`](../app/src/scope-mcp/route-exposure.ts); what is not listed is refused.

What ChatGPT reads, including your CV and profile, is sent to OpenAI under the terms of your account.

## Maintenance

- **After updating SCOPE**: refresh the server in ChatGPT's settings if it does not see new tools.
- **Replace the key**: write the new one to `api-key` with the command of step 2, repeat the `chown`, and run `sudo docker restart scope-tunnel`. Revoke the old key in the Platform.
- **Pause**: `sudo docker stop scope-tunnel`. To resume: `sudo docker start scope-tunnel`.
- **Remove**: `sudo docker rm -f scope-tunnel`, move the `tunnel` folder out of `/projects/scope-private`, and delete the tunnel and the key in the Platform.

## Problems

| Symptom | What to do |
|---|---|
| The panel says **Off** | `sudo docker ps -a` and `sudo docker logs --tail 50 scope-tunnel` |
| The panel says **Not ready** | Repeat the check of step 3. Usual causes: wrong tunnel ID, key without tunnel permission, no outbound HTTPS to `api.openai.com` |
| `permission denied` in the log | Repeat the `chown`; the program must have mode `755` |
| 401 or "invalid bearer token" | Create `mcp.auth` again: one line, `Bearer`, a space and the token |
| The tunnel is not offered in ChatGPT | It is not associated with that workspace, or your role lacks **Tunnels Read + Use**; wait 15 minutes after a change |
| Tools are missing | Refresh the server in ChatGPT's settings |

## Other MCP clients

A client on the same trusted network does not need the tunnel. The server speaks Streamable HTTP at `http://<server>:8831/mcp` and asks for `Authorization: Bearer <SCOPE_MCP_TOKEN>`; the token is in `/projects/scope-private/.env`. For example, in Claude Code:

```bash
read -rsp "SCOPE token: " SCOPE_MCP_TOKEN; echo
claude mcp add --transport http scope http://<server>:8831/mcp --header "Authorization: Bearer $SCOPE_MCP_TOKEN"
```
