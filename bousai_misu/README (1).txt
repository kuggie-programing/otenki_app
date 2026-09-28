最終確認メモ（2026-09-27）

・登録/ログイン画面では Leaflet/地図を読み込まない。
・地図は「わたしのまち」を開いた時だけ遅延読み込みする。
・現在地取得API（navigator.geolocation / getCurrentPosition / watchPosition / Leaflet locate）は使用しない。
・新規登録ボタンはスマホで全幅・最低62px。320x568の短い画面でも初期表示内に全体が入るよう短画面向け余白を調整。
・新規登録 → 登録直後ログイン検証 → ダッシュボード遷移をモックAPI付きChromiumで確認。
・320/375/390/768px幅、および320x568等の短い画面を確認。
・app_coreテスト14件PASS、JS/Python構文チェックPASS。
・quiz.json 154問のJSON構造検査PASS。
・空のotenki_data.jsonを同梱する初期化セット。既存データを引き継ぐ用途ではない。
