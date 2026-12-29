# Automatic deployment (GitHub Actions → VM with PM2)

Push to `whatsap-auto-bot` → CI runs → if every job passes, `.github/workflows/deploy.yml` connects to the VM over SSH and runs `pm2-deploy.sh`.
To make another branch live, change its name in `.github/workflows/ci.yml` (the push list and the `deploy` job) and check it out on the VM.

| Part | Where it goes |
|---|---|
| API (`server`) | PM2, restarted |
| WhatsApp bot (`PA`) | PM2, restarted, if PM2 runs it from this repo |
| Web app (`Tasks`) | `/var/www/taskflow/dist` |
| PA Control Center | `/var/www/pa-control/dist`, if `/var/www/pa-control` exists |

Other PM2 apps are not touched.

## One-time setup

### 1. Check the VM

```bash
cd /home/ubuntu/taskfow
git branch --show-current      # whatsap-auto-bot
git status --short             # only package-lock.json files may show as changed (" M")
ls server/.env Tasks/.env      # both must exist
sudo pm2 list                  # TaskFlow and PA; they run under root's PM2
sudo -n true && echo ok        # sudo must work without a password
free -m                        # memory plus swap: about 4 GB or more, since building the API takes about 3 GB
```

### 2. Make a key for deployments

On your own computer:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/atrium_deploy -N "" -C "github-deploy"
ssh-copy-id -i ~/.ssh/atrium_deploy.pub USER@VM_HOST
ssh -i ~/.ssh/atrium_deploy -o IdentitiesOnly=yes USER@VM_HOST "echo ok"
```

### 3. Add the GitHub secrets

Repo → Settings → Secrets and variables → Actions → New repository secret:

| Secret | Value |
|---|---|
| `VM_HOST` | IP address of the VM |
| `VM_USER` | The user you log in as; it needs sudo without a password |
| `VM_APP_DIR` | Full path of the project folder |
| `VM_SSH_KEY` | Output of `cat ~/.ssh/atrium_deploy` (the private key) |
| `VM_KNOWN_HOSTS` | Output of `ssh-keyscan VM_HOST` |
| `VM_PORT` | Only if SSH is not on port 22 |

Never install a GitHub self-hosted runner on the VM while this repo is public: a pull request from a stranger could run code there.

### 4. Push

Push to `whatsap-auto-bot` and watch the Actions tab. To repeat a failed deployment, open the run and choose "Re-run failed jobs".

## Upload size limits

The largest upload is set on the server with `UPLOAD_DIRECT_MAX_MB` (one request, default 50) and `UPLOAD_MAX_MB` (in chunks, default 10240) in `server/.env`. If you raise `UPLOAD_DIRECT_MAX_MB`, raise nginx's `client_max_body_size` for `/api` to match (for example `client_max_body_size 100m;`), then reload nginx. Otherwise nginx refuses those files before the API sees them.

## Deploying by hand

```bash
sudo bash /home/ubuntu/taskfow/deploy/pm2-deploy.sh /home/ubuntu/taskfow whatsap-auto-bot
```

Do not run the old script at the same time as a deployment.

## When a deployment fails

- **Before the switch** (build error, changed files on the VM): the running app stays as it was.
- **API does not answer after the restart:** the previous build is put back and the web apps are not published. Database migrations that already ran are not undone.
- The reason is in the Actions log, or on the VM with `sudo pm2 logs`.
- **"JavaScript heap out of memory" while building the API:** the log line "Building the API (build memory N MB)" shows what the build had. It gets up to 4 GB, at most three quarters of the VM's memory and swap, and the API needs about 3 GB; add memory or swap on the VM.
