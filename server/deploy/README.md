# Deploying Blips on the Pi

For a Raspberry Pi with 64-bit Debian 13, git and Tailscale already installed, and a user `adam`.
Run the commands in order, in bash, as `adam`. Lines starting with `sudo` need an admin password;
the others don't. Step 10 of `PLAN-server.md` explains the choices.

## 1. Node 24 (NodeSource)

Debian 13 only has Node 20; the server needs 22.13 or newer. NodeSource installs `/usr/bin/node`.

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x -o /tmp/nodesource_setup.sh
sudo bash /tmp/nodesource_setup.sh
sudo apt-get install -y nodejs
node --version   # v24.x
```

## 2. Code

```bash
git clone https://github.com/adamorucu/blips.git ~/blips
cd ~/blips/server && npm install
```

npm reports 3 high vulnerabilities in `domutils` (under `linkedom`). Don't run `npm audit fix --force`:
it breaks readable copies. The server parses pages in a worker with a 10 s limit instead.

## 3. Ollama and bge-m3

```bash
curl -fsSL https://ollama.com/install.sh | sh      # asks for sudo itself; adds ollama.service
ollama pull bge-m3
```

Ollama runs bge-m3 with a 4096-token context unless told otherwise (its default on a machine
without a GPU). bge-m3 takes 8192. Set Ollama's default context with a drop-in for its service:

```bash
sudo mkdir -p /etc/systemd/system/ollama.service.d
printf '[Service]\nEnvironment="OLLAMA_CONTEXT_LENGTH=8192"\n' | sudo tee /etc/systemd/system/ollama.service.d/context.conf
sudo systemctl daemon-reload
sudo systemctl restart ollama
```

Check: embed something, then `ollama ps` should show `8192` under CONTEXT for bge-m3.

```bash
curl -s http://localhost:11434/v1/embeddings -d '{"model":"bge-m3","input":["test"]}' | head -c 80; echo
ollama ps
```

## 4. Embedding settings

The server reads the endpoint and key from files. Ollama ignores the key, but the file must not be empty.

```bash
mkdir -p ~/.blips && chmod 700 ~/.blips
printf 'http://localhost:11434/v1/embeddings\n' > ~/.blips/embed-url
printf 'ollama\n' > ~/.blips/embed-key
chmod 600 ~/.blips/embed-url ~/.blips/embed-key
```

## 5. Vault (read-only, shallow)

Make a deploy key, then add `~/.ssh/vault_deploy.pub` to the vault repo on GitHub under
Settings > Deploy keys, with "Allow write access" left off.

```bash
ssh-keygen -t ed25519 -N '' -C 'blips-pi vault deploy key' -f ~/.ssh/vault_deploy
cat ~/.ssh/vault_deploy.pub
```

After adding it, clone once by hand. This also stores GitHub's host key in `~/.ssh/known_hosts`,
which the timer needs (it never asks questions).

```bash
GIT_SSH_COMMAND='ssh -i ~/.ssh/vault_deploy -o IdentitiesOnly=yes' git clone --depth 1 git@github.com:adamorucu/vault.git ~/vault
```

## 6. systemd units

```bash
sudo cp ~/blips/server/deploy/blips.service ~/blips/server/deploy/vault-pull.service ~/blips/server/deploy/vault-pull.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now blips.service vault-pull.timer
systemctl status blips.service --no-pager
journalctl -u blips.service -n 30 --no-pager
sudo systemctl start vault-pull.service && journalctl -u vault-pull.service -n 10 --no-pager
```

The units name `/home/adam`. For another user, edit `User=`, `Group=` and the paths first.

## 7. HTTPS over Tailscale

```bash
sudo tailscale serve --bg 8787
tailscale serve status
```

Without `sudo` this works only if `adam` was made the Tailscale operator (`sudo tailscale set --operator=adam`).

## Updating

```bash
cd ~/blips && git pull --ff-only && cd server && npm install
sudo systemctl restart blips.service
```
