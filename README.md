# rag-etude — RAG Entourage (hors MCP)

Versionne tout ce qui touche au RAG **sauf** le serveur MCP lui-meme
(`/opt/vault-mcp`, non versionne) et les donnees (miroir Obsidian,
index, volumes CouchDB : jamais ici).

Contenu : units systemd, endpoints nginx/MCP, scripts (sanitize,
collecte ChatGPT Web), compose CouchDB (obsidian-sync).

Source machine : vps-etude. Les `.env` / `rclone.conf` / cles restent
sur l hote (0600) et ne sont jamais commis.
