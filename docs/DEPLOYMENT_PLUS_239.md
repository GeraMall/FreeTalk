# Выпуск Plus239: порядок и проверенные результаты

Координатор выполняет серверные действия последовательно. API58, signaling22 и отдельное включение storage уже применены после его явного разрешения. Для API/signaling этого выпуска разрешено краткое переподключение только исходной комнаты: приватный одноразовый guard сохранял HMAC её room-set, принимал только пустой либо тот же набор и истекал через15минут. Общий `check-active-rooms.mjs --require-empty` остался неизменным; storage-рестарт прошёл с пустыми комнатами. Новые вызовы могут появиться между проверками, поэтому guard повторяется непосредственно перед остановкой. Подарок13 и независимая проверка резервной копии учитываются отдельно от установки кода; письма этим выпуском не отправлялись.

## Зафиксированные артефакты

| Компонент                | Ревизия / файл                                                                                                                  | SHA256                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| API58                    | source `8d5a3acc51328da7a0fa8abc44a8d5847c319e05`, `outputs/api58-release/freetalk-api-58-lifetime-rowcap.tar.gz` (300519 байт) | `93fd600b20fc05f8e64a0506a77bbeb88e2a53394d92dcbb1ee70aa581a97320` |
| Миграция034              | `apps/api/migrations/034_subscriptions_and_file_uploads.sql`                                                                    | `9fc8fb3ce1bc3aeb594fff109305f896c75a2ae6f62d41926a6b2467afbc0ed4` |
| signaling22              | source `6e03ceddba5061026288426451f990324db93b35`, `outputs/signaling58/final/server.bundle.mjs` (1191630 байт)                 | `b29d1a11711a78419fa6e2a108540d42dba4325e99a4fa91c8e2a9aa2ba798cf` |
| Рабочая база signaling21 | весь live bundle, воспроизведённый из `b775f28` побайтно (1181672 байт)                                                         | `4c6228c683ede9be8226f6e20f724080bc4b335bae58a394ff42f8946179f54b` |
| Приватный snapshot13     | `outputs/api58-release/lifetime-13.reviewed.private.json`, не в Git                                                             | `87e2e0666c18a12cad6d973b47dd242d1d77a3edcbcdd8abff3ec7004a56c539` |

API metadata — `outputs/api58-release/final-rowcap.metadata.json`; signaling metadata — `outputs/signaling58/final/metadata.json`. Оба runtime используют именно ws8.23.1. Старые архивы API58, включая lifetime-архив с SHA22ed7eae…, не использовать: финальный rowcap добавляет общий предел10000 строк метаданных, согласованный с HA. По сравнению с предыдущим lifetime-архивом изменились только `dist/chat-file-uploads.js` и его source map; миграция и защищённые модули сохранены.

Snapshot содержит только 13 проверенных UUID, администратора и cutoff `2026-12-05T11:31:40.451332Z`. Первый read-only запрос зафиксировал число и cutoff; список ID затем восстановлен read-only с условием `created_at <= cutoff` и `deleted_at IS NULL`, число осталось 13. Поздние регистрации не включаются, повторное применение этой кампании не добавляет новых людей и не отменяет более поздний явный revoke. UUID и сам snapshot не публиковать.

## Порядок

1. На primary сохранить свежий `api58-preflight.py` baseline, хеши конфигурации, PID, PostgreSQL role/schema; убедиться, что private storage выключено и в файле, и в процессе. Выполнить `deploy-api58.sh <archive> <SHA> <baseline> <metadata> --check`. При нуле активных комнат выполнить тот же скрипт с `--apply`. Он удерживает flock, ставит зависимости отдельно, сохраняет pg_dump, повторяет guard, применяет034 и marker атомарно (lock5s, statement60s, subprocess90s), проверяет health58/401/отсутствие disk-backed файлов. Signaling продолжает работать.
2. До изменения Caddy и HA снять свежий `signaling22-preflight.py` baseline. Выполнить `deploy-signaling22.sh <bundle> <metadata> <baseline> --check`, затем при нуле комнат `--apply`. Скрипт требует здоровый API58: новый batch-метод публичных значков должен появиться раньше signaling22. Общий flock исключает пересечение с API deployment. Проверяются старый bundle, API PID, hashes обоих env, effective signaling unit, Caddy и runtime TURN/ICE/auth settings; эти настройки не меняются. Это порядок **API58 → signaling22 → HA**, потому что следующая HA-операция намеренно меняет Caddy для защиты download-ticket; применять signaling-deployer со старым Caddy-baseline после этого нельзя.
3. Только после green изолированного Linux+PG теста и отдельного peer review установить подготовленные HA helper/forced-command/логирование. Guarded HA-план принадлежит отдельной ветке `test/ha-private-files-239`, финальная проверенная ревизия `1c7c1f615419652e7034475130b966d9281bcf40`. CI47521056959 прошёл с точным API `8d5a3ac`:1ГиБ/128 чанков, настоящая физическая PG16-реплика, paused-replay barrier, post-promotion Range206 и Caddy2.11.7/2.11.9. Peer review подтвердил исправления interrupted-candidate cleanup и replay-before-ACK/cleanup. Это одобрение исходников и лабораторного стенда, а не реальных SSH/fencing или production installation. Перед установкой обязательны свежие before-хеши, роль, свободное место, guard ключа и синтетическая проверка mirror.
4. Проверить root-owned receipt-каталог `/var/lib/trlka-upload-mirror/receipts` (0755, файлы0644), API-writable queue `/var/lib/freetalk/upload-mirror-requests` (0700), private data `/var/lib/freetalk/chat-uploads` (0700). Для production включить `CHAT_UPLOAD_STORAGE_DIR`, `CHAT_UPLOAD_STORAGE_MAX_BYTES=2147483648`, `CHAT_UPLOAD_REQUIRE_MIRROR=true`, `CHAT_UPLOAD_MIRROR_REQUEST_DIR`, `CHAT_UPLOAD_MIRROR_RECEIPT_DIR`. API не получает SSH-ключи и команды root. При необходимости перезапуска повторить empty-room guard. Проверить работающий process env только presence/hash, не печатать значения секретов.
5. Выполнить контролируемый большой upload/download/Ranges и отказ mirror: сообщение должно публиковаться только после verified root receipt, при недоступном mirror — bounded503 без сообщения. Неполные pending uploads не должны блокировать voice failover. Проверить существующие bytea-файлы, приватный ACL, revoked session/ticket и отсутствие capability query в обоих слоях журналов. Продвижение reserve обязано ждать WAL metadata для опубликованных файлов. Лабораторный тест1GiB не заменяет эту production-проверку.
6. Выдать только snapshot13 приведённой ниже командой и проверить агрегаты. Затем проверить публичный hasPlus (только boolean), свой lifetime=true/expiresAt=null, checkoutAvailable=false и включённый resumable upload. Координатор публикует web/desktop239 после этой проверки.

## Секрет-безопасная выдача13

Команды запускаются root на активном primary после проверки role/health и SHA. `EnvironmentFile` читает systemd: не использовать shell `source` для файла с секретами и не печатать его. Предполагается, что координатор загрузил reviewed snapshot в `/root/trlka-ha/release239/api58/lifetime-13.reviewed.private.json`; если имя отличается, заменить только этот исходный путь.

```sh
install -d -o root -g freetalk -m 0750 /var/lib/freetalk/ops
install -o freetalk -g freetalk -m 0600 /root/trlka-ha/release239/api58/lifetime-13.reviewed.private.json /var/lib/freetalk/ops/lifetime13.reviewed.json
test "$(sha256sum /var/lib/freetalk/ops/lifetime13.reviewed.json | cut -d' ' -f1)" = 87e2e0666c18a12cad6d973b47dd242d1d77a3edcbcdd8abff3ec7004a56c539
systemd-run --quiet --wait --pipe --collect --unit=trlka-plus-lifetime13 \
  -p User=freetalk -p Group=freetalk \
  -p WorkingDirectory=/opt/freetalk/api \
  -p EnvironmentFile=/etc/freetalk/api.env \
  -p NoNewPrivileges=true -p ProtectSystem=strict -p PrivateTmp=true \
  /opt/node-v22/bin/node /opt/freetalk/api/dist/grant-existing-plus.js apply \
  /var/lib/freetalk/ops/lifetime13.reviewed.json \
  87e2e0666c18a12cad6d973b47dd242d1d77a3edcbcdd8abff3ec7004a56c539
python3 /root/trlka-ha/release239/api58/verify-lifetime13.py \
  /var/lib/freetalk/ops/lifetime13.reviewed.json \
  87e2e0666c18a12cad6d973b47dd242d1d77a3edcbcdd8abff3ec7004a56c539
```

Ожидается `granted=13`, `snapshotCount=13`, `skippedDeletedOrUnavailable=0`, `realtimeNotified=true`. Проверка должна вернуть existingNonDeleted/activeLifetime/batchRecipients/auditRows по13, batchCount1, snapshotMatches=true, duplicateAuditRows0, verifiedAdminActor=true. Повтор той же команды — `already-applied`, без новых audit-строк. Если учётная запись удалена после freeze, script не выдаёт подписку удалённой записи; расхождение с13 требует объяснения перед объявлением результата, а не включения нового пользователя вместо неё.

## Фактическая контрольная передача

На двух новых явно помеченных синтетических аккаунтах (не имитация существующего пользователя или администратора) выполнены реальные HTTP-запросы: Basic20МиБ+1 отвергнут, временный QA Plus допускает резерв1ГиБ с последующей отменой,40МиБ приняты5чанками, повтор offset даёт409. После исправления mount namespace двух root-worker units тот же upload успешно завершён по root-owned mirror receipt. Скачивание по фактически возвращённому публичному ticket URL совпало по SHA256, Range206 пересёк границу8МиБ, отзыв тестовой сессии сделал уже выданный URL недействительным. Health во время повторной финализации ответил за11мс. Данные оставлены для независимой проверки пяти чанков на reserve; удаление выполняется отдельными штатными API удаления чата и собственных тестовых аккаунтов. Это40МиБ через реальный WAN, а1ГиБ/128чанков отдельно проверены на изолированном стенде.

Первый complete вернул ограниченный503 без публикации сообщения: системные отдельные ReadWritePaths создавали разные bind mounts и root hard-link получал EXDEV. Исправлены только два новых root-worker units до общего writable `/var/lib`; `ProtectSystem=strict` и API unit сохранены. После успешной проверки workers/receipt повторён **тот же** upload, без новых аккаунтов и повторной загрузки40МиБ.

## Откат и пределы

Deployer первого API-шага умеет вернуть прежний код, сохранив additive034; он проверяет старый health. После появления disk-backed сообщений API56/57 их не прочитает, поэтому такой откат больше не разрешён: сохраняются API58, chunks, receipt и replicated metadata; нужен отдельный forward fix или проверенный file-aware rollback. Не восстанавливать старый dump поверх новых сообщений. Signaling22 откатывается к проверенному bundle21 с bounded health, без смены env/TURN/Caddy.

2GiB — общий объём completed+reserved, не unlimited storage; на резерве около7.46GB свободно. Платёжный провайдер не настроен, checkout=false. Ограничения capture/sender проверяются обычным клиентом и выдаются trusted API/signaling, но P2P-архитектура не позволяет серверу доказать размеры каждого видеокадра злонамеренного клиента. Room chat сохраняет самостоятельный транспортный лимит10MiB. Строгую гарантию FPS2560×1440 нельзя вывести из файлового или signaling smoke-теста.
