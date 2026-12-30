# Configuração do Domínio, E-mail e Formulário (Valerifri)

Arquitetura escolhida:
- **Dominios.pt:** mantém apenas o registo do domínio `valerifri.pt` (Nameservers apontados para a Cloudflare).
- **Cloudflare (Gratuita):** gere todo o DNS + Turnstile + Worker.
- **GitHub Pages (Gratuito):** aloja o site público (`valerifri.pt` e `www.valerifri.pt`).
- **Microsoft 365 Empresas Basic EEA:** caixa de entrada `geral@valerifri.pt` (50 GB) + OneDrive (1 TB).
- **Cloudflare Worker + Turnstile + Resend:** envio seguro do formulário com n.º de ticket (`VLF-2026-...`), **zero segredos** no repositório público do GitHub.

---

## Passo 1 — Passar o DNS para a Cloudflare
1. Cria conta gratuita em [dash.cloudflare.com](https://dash.cloudflare.com) e adiciona `valerifri.pt`.
2. Copia os 2 **Nameservers** da Cloudflare e cola-os na **Dominios.pt** em *Gerir Domínio → Servidores de Nome*.

## Passo 2 — Ativar Microsoft 365 (`geral@valerifri.pt`)
1. Subscreve o plano **Microsoft 365 Empresas Basic EEA**.
2. No painel de administração da Microsoft, adiciona `valerifri.pt`.
3. Adiciona na Cloudflare os registos DNS fornecidos pela Microsoft (TXT de verificação, MX, CNAME `autodiscover` e SPF).
4. Cria a conta principal `geral@valerifri.pt` (e aliases gratuitos se quiseres, ex.: `orcamentos@valerifri.pt`).

## Passo 3 — Ligar o GitHub Pages ao domínio
1. No DNS da Cloudflare, adiciona:
   - **4 registos A** em `@` (nuvem **cinzenta / DNS only** para o GitHub validar o SSL):
     - `185.199.108.153`
     - `185.199.109.153`
     - `185.199.110.153`
     - `185.199.111.153`
   - **1 registo CNAME** de `www` → `[teu-utilizador].github.io` (nuvem **cinzenta / DNS only**).
2. Nas definições do repositório (**Settings → Pages**), escreve `valerifri.pt` em *Custom domain* e ativa **Enforce HTTPS**.

## Passo 4 — Criar conta e chave no Resend
1. Cria conta em [resend.com](https://resend.com).
2. Vai a **API Keys → Create API Key** e copia a chave (`re_...`).
3. Vai a **Domains → Add Domain** e verifica `valerifri.pt` adicionando os registos DKIM/SPF na Cloudflare.
   - **Importante (SPF):** para não haver conflito com o registo SPF raiz do Microsoft 365, usa um subdomínio de envio no Resend (ex.: `mail.valerifri.pt`) **ou** junta ambos no mesmo TXT `v=spf1` na raiz.
   - Enquanto não verificares o domínio, só consegues enviar e-mails para o e-mail da própria conta Resend usando `onboarding@resend.dev`.

## Passo 5 — Criar widget anti-spam (Cloudflare Turnstile)
1. Na Cloudflare, vai a **Turnstile → Add Widget**.
2. Adiciona os domínios permitidos (`valerifri.pt`, `www.valerifri.pt`, e opcionalmente `teu-utilizador.github.io`).
3. Copia as duas chaves:
   - **Site Key** (pública — vai para o `index.html`)
   - **Secret Key** (privada — vai **só** para o Worker!)

## Passo 6 — Criar e configurar o Cloudflare Worker
1. Na Cloudflare, vai a **Workers & Pages → Create → Create Worker** (ex.: `valerifri-contacto`).
2. Cola o conteúdo de [worker/worker.js](worker/worker.js) no editor e faz **Deploy**.
3. Em **Settings → Variables and Secrets**, adiciona:
   - **Secrets** (tipo *Secret*, encriptados):
     - `RESEND_API_KEY` → a chave `re_...` do Passo 4
     - `TURNSTILE_SECRET_KEY` → a **Secret Key** do Passo 5
   - **Variáveis** (tipo *Text*):
     - `ALLOWED_ORIGINS` → `https://valerifri.pt,https://www.valerifri.pt,https://teu-utilizador.github.io`
     - `TO_EMAIL` → `geral@valerifri.pt`
     - `FROM_EMAIL` → `Website Valerifri <noreply@valerifri.pt>` (ou `noreply@mail.valerifri.pt` se usares subdomínio no Resend; em testes iniciais `onboarding@resend.dev`)
     - `SEND_CLIENT_CONFIRMATION` → `false` (muda para `true` depois de verificares o domínio no Resend)
4. *(Opcional, para tickets sequenciais `VLF-2026-0001` e rate limit por IP)*:
   - Em **Storage & Databases → KV**, cria um namespace (ex.: `VALERIFRI_TICKETS`).
   - No Worker → **Settings → Bindings → Add → KV Namespace**, liga esse namespace com o nome de binding **`TICKETS_KV`**.
5. Copia o **URL público do Worker** (ex.: `https://valerifri-contacto.teu-user.workers.dev`).

## Passo 7 — Ligar o `index.html`
No ficheiro `index.html`, substitui apenas os 2 valores públicos:
1. `data-sitekey="COLOCA_AQUI_A_SITE_KEY_TURNSTILE"` → pela **Site Key** pública do Passo 5.
2. `const WORKER_URL = 'https://COLOCA_AQUI_O_URL_DO_WORKER.workers.dev';` → pelo **URL do Worker** do Passo 6.

Depois é só fazer push para o GitHub Pages — **zero passwords ou chaves privadas no repositório público!**
