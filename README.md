# CloakBrowser Playwright ESM

Minimal ESM script that connects Playwright to a CloakBrowser profile over CDP.

## Setup

```bash
npm install
```

## Run

```bash
PROFILE_ID=your-profile-id npm start
```

Optional:

```bash
TARGET_URL=https://example.com PROFILE_ID=your-profile-id npm start
```

You can also provide the full CDP endpoint:

```bash
CDP_URL=http://localhost:8080/api/profiles/your-profile-id/cdp npm start
```
# chatgpt-autopay
