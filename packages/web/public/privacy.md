# palserver GUI 隱私權政策

生效日期:2026-12-15

palserver GUI(下稱「本軟體」)由 io software(開發者 Eason Lu / Dalufish)開發。
本政策說明本軟體會連線到哪些外部服務,以及我們不收集哪些資料。

## 匿名使用統計(已移除)

本軟體**不再收集匿名使用統計**。先前版本的 agent 會回報匿名安裝識別碼、伺服器建立/啟動次數
與玩家識別碼的單向雜湊;這項功能已從 agent、GUI 與官方網站全部移除,伺服器也不再接收或儲存
這類事件(舊版 agent 送出的回報會被拒絕,不影響使用)。

## 自動更新檢查

若啟用自動更新檢查(預設開啟),agent 會定期向 **GitHub** 查詢最新的 release 列表。
這個請求不含任何識別資訊,但 GitHub 作為服務提供者會看到你的 IP 位址
(適用 GitHub 自己的隱私權政策)。可在「設定」→「GUI 更新」關閉,或設定環境變數
`PALSERVER_AUTO_UPDATE=0` 完全停用。

## 我們不收集什麼

- 不記錄、不儲存你的 IP 位址(傳輸經過 Cloudflare 網路,但我們的程式不讀取、不落地)
- 不收集伺服器名稱、密碼、世界設定、存檔內容
- 不收集聊天內容、玩家名稱、Steam 帳號資料
- 不收集任何可直接識別你個人身分的資訊

## 政策變更與聯絡方式

政策若有變更,會更新於本頁(GUI 內「隱私權政策」)與 GitHub repo。
有任何疑問,歡迎透過
[GitHub Issues](https://github.com/io-software-ai/palserver-gui/issues) 或
[Discord](https://discord.gg/sgMMdUZd3V) 與我們聯繫。
