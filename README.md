# Every Stream (site + admin panel, videos on Render)

Public site `/`, admin panel `/admin`. Videos are saved on the Render server's disk and played from there.
No Backblaze or other storage needed.

## IMPORTANT: Render disk

- **Free Render web service has NO permanent disk.** Every deploy or restart deletes uploaded videos. Use it only for testing.
- For real use you need a **paid web service (Starter, about $7/month)** plus a **Persistent Disk** (about $0.25 per GB per month, so 20 GB is about $5).
- Free Render Postgres also expires after 30 days. Use a paid database for real use.

## 1. Deploy

1. Upload this folder to a GitHub repo.
2. Render -> your Web Service -> connect the repo.
   - Build command: `npm install`
   - Start command: `npm start`
3. Render -> your service -> **Disks -> Add Disk**
   - Name: `media`, Mount path: `/var/data`, Size: 20 GB (you can increase later).
4. **Environment** variables:

| Name | Value |
|---|---|
| `DATABASE_URL` | your Render Postgres **Internal Database URL** |
| `ADMIN_PASSWORD` | the password you choose for /admin |
| `SESSION_SECRET` | any long random text (40+ characters) |
| `DATA_DIR` | `/var/data` |
| `MAX_UPLOAD_GB` | optional, default `5` |

5. Save. Render deploys. In the logs you should see `Every Stream listening on 10000`.

## 2. Use

Open `https://YOUR-SITE.onrender.com/admin`, log in, **+ Add title**, choose the video(s), tick the rights box, **Save**.
Videos upload in 8 MB pieces and resume automatically if the network drops. Keep the page open until 100%.

## Tips

- Upload **MP4 (H.264 video + AAC audio)**. MKV / HEVC usually does not play in a browser. Convert with HandBrake first.
- Several audio languages: **+ Video / language**, one file per language.
- Subtitles must be **.vtt** files.
- Watch links expire after 6 hours and are re-created every time someone presses play.
- Only publish content you own, are licensed to stream, or that is in the public domain.
