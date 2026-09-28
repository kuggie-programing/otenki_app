まいにち防災 MODALFIX1 最終確認 2026-09-27

対象
- まちの記録（危険／安全／子ども110番）の登録モーダル

修正理由
- 地区選択や「場所を付けない」を選んでも、背面のLeaflet地図がモーダルより前に重なって見える状態があった。
- 小さい画面ではモーダル下部までスクロールできず、「記録する」ボタンへ到達しづらかった。
- OpenStreetMap標準タイルが403 Access blocked表示になる環境があった。

修正
1. 登録モーダルのz-indexを5000に固定。
2. モーダル外枠を縦スクロール可能に変更。
3. 操作ボタン行をsticky bottomに変更。
4. モーダル表示中は背景のhazardOverviewMapをvisibility:hidden。
5. hazardMapSelectWrapはhidden属性＋hiddenクラスの二重制御。
6. 地図選択モード時だけhazardMapSelectWrapを表示。
7. タイルURLを https://tile.openstreetmap.jp/{z}/{x}/{y}.png に変更。
8. Service Workerキャッシュを20260927-modalfix1へ更新。

自動確認
- node --check main.js: PASS
- node --check sw.js: PASS
- node --check api-config.js: PASS
- Python py_compile: PASS
- pytest test_core.py: 14/14 PASS
- quiz.json: 154問
- navigator.geolocation / getCurrentPosition / watchPosition / Leaflet locate(): 0件
- 旧 tile.openstreetmap.org 参照: 0件
- 旧 20260927-uifix2 参照: 0件

Chromium DOM/UI確認（set_content方式。ローカルHTTPは管理ポリシーで遮断されるため）
1680x896:
- モーダル z-index 5000
- 初期area: 地図選択欄 display:none / hidden=true
- 背景地図 visibility:hidden
- 記録ボタン表示: OK

390x664:
- modalScrollHeight 868 > clientHeight 664（縦スクロール可能）
- 初期area: 地図選択欄非表示
- none: 地図選択欄非表示
- map: 地図選択欄表示
- スクロール後も記録ボタン表示: OK

320x568:
- modalScrollHeight 884 > clientHeight 568（縦スクロール可能）
- 初期area: 地図選択欄非表示
- none: 地図選択欄非表示
- map: 地図選択欄表示
- スクロール後も記録ボタン表示: OK

注意
- Flask実起動統合テストは、この作業環境にFlaskがないため未実施。
- main.py/API保存ロジックには今回のUI修正で変更を加えていない（APP_VERSIONのみ更新）。
