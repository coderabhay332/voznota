# Competitive Research — Otter.ai Full Reverse Engineering

> This document contains findings from full reverse engineering of the Otter.ai Android APK (`com.aisense.otter`) and web app. Used to understand their architecture and build a better product for Brazil.

---

## 1. App Identity

| Field | Value |
|---|---|
| Package | `com.aisense.otter` |
| Company | AISense Inc. |
| App version | 4.9.0 |
| Build commit | `9f47e1dfd5cfe8571e199683425def274b5c58c9` |
| APK build commit | `db7336e39251dab5ec11b6ab2362ea6b2b56becf` |
| Build variants | `productionRelease`, `qaRelease`, `stagingRelease` |
| DEX files | 5 (classes.dex – classes5.dex) |
| Total classes | 47,911 |
| Total methods | 226,101 |
| Decompiled Java files | 31,987 |
| Otter-specific classes | 5,524 |

---

## 2. Backend Environments

| Environment | API Base | WebSocket |
|---|---|---|
| Production | `https://api.aisense.com` | `wss://ws.aisense.com` |
| Staging | `https://api-staging.aisense.com` | `wss://ws-staging.aisense.com` |
| QA | `https://api-qa.aisense.com` | `wss://ws-qa.aisense.com` |
| Web proxy | `https://otter.ai/forward/api/v1/` | — |
| Event service | `https://event-service.otter.ai/` | — |
| Event staging | `https://event-service-staging.otter.ai/` | — |

---

## 3. Complete API Endpoint Map (92 confirmed from Retrofit interface)

All routes hit `api.aisense.com` via the proxy `otter.ai/forward/api/v1/`

### Auth & Account (18 endpoints)
```
POST /api/v1/login                         postLogin(Authorization, username, appid, cv, deviceUuid, tzStr)
POST /api/v1/logout                        postLogout(deviceUuid, os)
POST /api/v1/create_user                   postCreateUser(firstName, lastName, email, password, ts, algorithm, signature, appId, username, deviceUuid, tzStr)
POST /api/v1/ml_login                      postLoginToken(token, deviceId, deviceUuid, tzStr)
POST /api/v1/saml_auth                     samlAuth(Authorization, workspaceHandle, deviceUuid, appid, AuthNRequestID, tzStr, ssoData)
POST /api/v1/saml_redirect_url             samlRedirectUrl(workspaceId, appid, algorithm, ts, signature)
POST /api/v1/send_magic_link               sendLoginToken(email, deviceId)
POST /api/v1/google_sign_in_with_password  googleSignIn(clientIdToken, deviceUuid, serverAuthToken, password, resetPassword, tzStr)
POST /api/v1/microsoft_sign_in             microsoftSignIn(idToken, deviceId, deviceUuid, os, scopes, password, resetPassword, tzStr)
POST /api/v1/set_google_server_auth_token  connectGoogleAccount(serverAuthToken, retCurrentMeeting)
POST /api/v1/set_microsoft_server_auth_token connectMicrosoftAccount(serverAuthToken, os, scopes, retCurrentMeeting)
POST /api/v1/delete_google_server_auth     disconnectGoogleAccount(email)
POST /api/v1/delete_microsoft_server_auth  disconnectMicrosoftAccount(email, scope)
POST /api/v1/check_email                   checkEmail(email, ts, algorithm, signature, appId)
POST /api/v1/email_confirm                 confirmEmail(token)
POST /api/v1/reset_password                resetPassword(email)
POST /api/v1/invitation_decode             decodeInvite(token)
POST /api/v1/delete_user_account           deleteUserAccount(method, token)
```

### User & Profile (8 endpoints)
```
GET  /api/v1/user                          getUser()
POST /api/v1/edit_user_name                setUserName(firstName, lastName)
POST /api/v1/upload_profile_image          postUserProfileImage(image)
POST /api/v1/device                        postDevice(uuid, appid, os, osv, manufacturer, model, operator, cv, language, country, screenW, screenH)
POST /api/v1/push_id                       postPushId(deviceUuid, os, playerId)
POST /api/v1/disable_push_id               disablePushId(deviceUuid, os)
GET  /api/v1/contacts                      getContacts(modifiedAfter)
GET  /api/v1/get_jwt_token                 getToken()
```

### Recordings / Speeches (20 endpoints)
```
GET  /api/v1/speeches                      getSpeeches(modifiedAfter, lastLoadTs, pageSize)
GET  /api/v1/speech                        getSpeech(otid)
POST /api/v1/speech_start                  postSpeechStart(otid, speechId, startTime, title, appid, uuid, cv, network, eventId, groupId, folderId, language, country, selfEnroll, calendarMeetingId, meetingOtid, ignoreMeetingEvent, shareeContactEmails, lidEnabled)
POST /api/v1/speech_finish                 postSpeechFinish(otid, startTime, endTime, samples, selfEnrollment)
POST /api/v1/finish_speech_upload          postFinishSpeechUpload(bucket, key, otid, title, startTime, appid, uuid, cv, network, groupId, folderId, language, country)
GET  /api/v1/speech_upload_params          → S3 presigned upload params
POST /api/v1/set_speech_title              postSetSpeechTitle(otid, title)
POST /api/v1/set_speech_read               setSpeechRead(otid)
POST /api/v1/update_speech_setting         updateSpeechSetting(otid, ...)
POST /api/v1/bulk_to_trash_bin             bulkMoveSpeechToTrash(otidList)
POST /api/v1/bulk_back_from_trash_bin      bulkMoveSpeechBackFromTrash(otidList)
POST /api/v1/move_to_trash_bin             moveToTrashBin(otid)
POST /api/v1/bulk_delete_speech            permanentlyDeleteSpeech(otids)
POST /api/v1/clear_trash_bin               clearTrash()
GET  /api/v1/get_deleted_speeches          getDeletedSpeeches()
POST /api/v1/unlock_full_transcript        unlockFullTranscript(speechOtid)
POST /api/v1/share_speech                  shareSpeechViaUrl(speechOtid, startMsec, endMsec)
GET  /api/v1/shared_speech                 getSharedSpeech(sharingId)
POST /api/v1/request_speech_access         requestSpeechAccess(speechOtid)
MULTIPART /api/v1/sound                    postSound(otid, offset, samples, totalSamples, startTime, audioPart)
```

### Transcript & Editing (10 endpoints)
```
GET  /api/v1/start_edit_transcripts        startEditingTranscripts(speechOtid, timestamp)
POST /api/v1/edit_transcripts              editTranscripts(request)
POST /api/v1/finish_edit_transcripts       finishEditingTranscripts(sessionId)
POST /api/v1/set_transcript_speaker        setTranscriptSpeaker(speechOtid, transcriptUuid, speakerId)
POST /api/v1/create_speaker                createSpeaker(speakerName)
POST /api/v1/rename_speaker                renameSpeaker(speakerId, speakerName)
GET  /api/v1/speakers                      getAllSpeakers()
POST /api/v1/redo_speaker_match            redoSpeakerMatch(speechOtid)
POST /api/v1/rate_transcript               rateTranscript(speechOtid, rating, feedback, contribute)
POST /api/v1/add_speech_reaction           addSpeechReaction(speechOtid, transcriptUuid, reaction)
```

### AI Features (5 endpoints)
```
GET  /api/v1/abstract_summary              getAbstractSummary(speechOtid)
GET  /api/v1/applied_speech_template       getAppliedSpeechTemplate(speechOtid, templateId)
POST /api/v1/rate_outline                  rateOutline(speechOtid, rating)
POST /api/v1/my_agenda                     myAgenda(...)
GET  /api/v1/meeting                       getMeeting(meetingId)
```

### Vocabulary (3 endpoints)
```
GET  /api/v1/get_custom_vocabulary         getCustomVocabulary()
POST /api/v1/add_custom_vocabulary         addCustomVocabulary(scope, type, vocabularyToAdd)
POST /api/v1/remove_custom_vocabulary      removeCustomVocabulary(scope, phraseIdList)
```

### Organization — Folders (7 endpoints)
```
GET  /api/v1/folders                       getFolders()
POST /api/v1/create_folder                 createFolder(folderName)
POST /api/v1/delete_folder                 deleteFolder(folderId)
POST /api/v1/rename_folder                 renameFolder(folderId, newName)
POST /api/v1/add_folder_speeches           addSpeechToFolder(folderId, speechOtidList)
POST /api/v1/remove_folder_speeches        removeSpeechFromFolder(folderId, speechOtidList)
GET  /api/v1/list_folder_speeches          getFolderSpeeches(folderId, pageSize, lastLoadSpeechId, modifiedAfter)
```

### Groups / Channels (8 endpoints)
```
GET  /api/v1/list_groups                   listGroups()
POST /api/v1/create_group                  createGroup(name)
POST /api/v1/delete_group                  deleteGroup(groupId)
POST /api/v1/rename_group                  renameGroup(groupId, newName)
POST /api/v1/leave_group                   leaveGroup(groupId, deleteHistory, newOwnerEmail)
POST /api/v1/add_group_members             addGroupMembers(groupId, memberEmails)
POST /api/v1/delete_group_members          deleteGroupMembers(groupId, memberEmails)
POST /api/v1/add_group_message             addGroupMessage(groupId, speechId, permission)
```

### Billing (3 endpoints)
```
GET  /api/v1/plans                         getPlans()
GET  /api/v1/subscription                  getSubscription()
POST /api/v1/plan_subscribe_android        purchaseSubscription(orderId, packageName, productId, token)
```

### Search & Feed (4 endpoints)
```
POST /api/v1/advanced_search               advancedSearch(appid, query, otid, beginDate, endDate, relevance, groupIds, folderIds, speakers, size, scrollId, in, sessionId)
GET  /api/v1/get_feed_cards                getFeedCards(appid, timeZone, syncCalendar)
POST /api/v1/dismiss_feed_card             dismissFeedCard(cardId, snooze, resurface)
GET  /api/v1/get_user_notifications        getUserNotifications()
```

### Integrations — Dropbox (8 endpoints)
```
POST /api/v1/dropbox_access_token_connection  dropboxAccessTokenConnection(accessToken, dropboxId, dropboxAccountId, refreshToken, expiresAt)
GET  /api/v1/dropbox_config                   dropboxConfig(autoImport, autoExport, dropboxAccountId)
POST /api/v1/dropbox_disconnect               dropboxDisconnect(dropboxAccountId)
POST /api/v1/dropbox_download                 dropboxDownload(url, groupId, folderId)
POST /api/v1/dropbox_speech_pdf               dropboxExportPdf(otids, dropboxAccountId)
POST /api/v1/dropbox_speech_srt               dropboxExportSrt(...)
POST /api/v1/dropbox_speech_txt               dropboxExportTxt(...)
POST /api/v1/dropbox_speech_word              dropboxExportWord(...)
```

---

## 4. WebSocket Protocol (Exact Implementation)

### Two Connection Types

**Type 1 — Upload (live recording)**
```
Endpoint:  wss://ws.aisense.com/api/v2/client?endpoint=speech&userid={userId}
Auth:      JWT from GET /api/v1/get_jwt_token
URL param: serverProvidedUrl (from postSpeechStart response field ws_url)
Purpose:   Stream PCM audio chunks, receive Kaldi transcript segments in real-time
```

**Type 2 — Update (collaborative viewing)**
```
Endpoint:  wss://ws.aisense.com/api/v2/client?endpoint=speech_update&userid={userId}&speech_id={speechId}&index={index}&presence=true
Auth:      pubsub_jwt (from speech object)
Purpose:   Real-time updates when multiple users view the same transcript
```

### Full Live Recording Auth Flow
```
1. GET  /api/v1/get_jwt_token         → { token }
2. POST /api/v1/speech_start(...)     → { ws_url, token, pubsub_jwt, otid, session_info }
3. Connect WebSocket at ws_url with token
4. Stream audio: MULTIPART POST /api/v1/sound(otid, offset, samples, totalSamples, startTime, audioPart)
5. Receive real-time Kaldi segments: { transcript_id, f_kaldi, start, end, transcript, speaker_id }
6. POST /api/v1/speech_finish(otid, startTime, endTime, samples)
```

### Key Finding: STT Engine
Every transcript segment contains `f_kaldi` identifier. **Otter uses custom Kaldi ASR, not Whisper.**  
This is an English-optimized Kaldi build — it has poor PT-BR accuracy because Kaldi requires language-specific acoustic models that Otter never trained for Portuguese.

---

## 5. Android App Architecture

### Kotlin Module Names
- `otter-android.data.model:network_productionRelease`
- `otter-android.data:model_productionRelease`
- `otter-android.data:modellegacy_productionRelease`
- `otter-android:app_productionRelease`

### Key Internal Classes
```
com.aisense.otter.api.ApiService                        — Retrofit interface (92 methods)
com.aisense.otter.api.streaming.WebSocketService        — WS connection factory
com.aisense.otter.service.AudioRecordService            — foreground recording service
com.aisense.otter.service.AudioRecordThread             — PCM capture thread
com.aisense.otter.service.AudioUploadService            — S3 upload service
com.aisense.otter.service.ScheduleUploadJobService      — deferred upload scheduler
com.aisense.otter.data.repository.SpeechRepository      — speech data layer
com.aisense.otter.data.repository.RecordingRepository   — local Room DB operations
com.aisense.otter.data.subscription.plan.SubscriptionRepository — billing state
com.aisense.otter.manager.AnalyticsManager              — analytics dispatcher
com.aisense.otter.app.ResumeLocalRecordingUploadUseCase — crash recovery upload
```

### AudioRecordService Dependencies (Injected via Hilt)
```
RecordingRepository       — local Room DB operations
SpeechRepository          — speech CRUD + API calls
UserAccount               — session/auth state
AnalyticsManager          — Amplitude/Braze/RudderStack dispatch
SubscriptionRepository    — plan/billing state
AudioRecordThread         — PCM capture thread (volatile)
ServiceHandler            — message handler (HandlerThread)
```

### RecordingState Machine
```
Stopped → Recording → Paused → Recording → Uploading → Uploaded → Synced
                                                │
                                          (interrupted) → Stopped (with s3UploadData saved for resume)
```

### Native Libraries (Android)
| Library | Purpose |
|---|---|
| `libsurface_util_jni.so` | Surface/display rendering JNI |
| `libimage_processing_util_jni.so` | Image processing JNI |
| `libdatastore_shared_counter.so` | DataStore atomic counter |
| `libandroidx.graphics.path.so` | AndroidX graphics path |

> **No custom ASR/DSP native lib** — all STT is 100% server-side over WebSocket.

---

## 6. Room Database Schema (21 tables, extracted from DEX SQL DDL)

```sql
Speech(speech_id, title, start_time, duration, local, end_time, modified_time, deleted,
       block_transcript_display, block_summary_display, from_shared, unshared, summary,
       short_summary, shared_by_id, owner_id, download_url, audio_url,
       transcript_updated_at, process_finished, upload_finished, is_read, hasPhotos,
       live_status, live_status_message, word_clouds, access_status)

Recording(otid, speechId, filename, title, startTime, endTime, samples, uploadedSamples,
          finished, uploadFinished, group_id, folder_id, synced, stream, mimeType,
          eventId, shereeContactEmails, type, uploading, archived, calendarMeetingId,
          meetingOtid, recordingState, memoryState, recordingStateHistory, s3UploadData)

RecordingState(speechOtid, runAsForegroundService)

HomeFeedSpeech(otid, title, duration, start_time, owner_id, owner_name, speaker_count,
               word_count, has_summary, process_finished, is_read, folder_id, group_id,
               sharing_info, speakers, images)

HomeFeedSpeechFilter(speech_otid, filter)

FolderSpeech(folder_id, speech_id, user_id)

Group(id, name, created_at, last_modified_at, is_deleted, owner_id, member_count,
      message_count, permission, description, avatar_url, speech_count)

SimpleGroup(id, name, created_at, member_count, message_count)

GroupMember(id, created_at, email, group_id, last_modified_at, member_id)

GroupMessage(id, created_at, last_modified_at, group_id, is_deleted, speech_id, permission)

AppliedSpeechTemplate(speech_id, id, speech_template_id, speech_template_name,
                       current_template_version_id, can_refresh, is_canonical)

AppliedSpeechTemplateBlockStatus(template_id, block_id, status)

topic_entity(id, speech_id, uuid, created_at, text, topic_name, last_modified_at,
             deleted_at, workspace_topic_id)

TopicInsight(id, speech_id, uuid, created_at, text, topic_name, last_modified_at,
             deleted_at, workspace_topic_id)

ai_chat_session(uuid, title, created_at, last_activity_at, last_applied_contexts)

ai_chat_message(uuid, created_at, is_bot, sender_name, type, text, deleted_at,
                thread_uuid, reply_count, finished, rating)

chatMessage2(uuid, created_at, is_bot, sender_name, type, text, deleted_at,
             thread_uuid, reply_count, finished, rating, follow_up_questions, helpful)

Speaker(id, self_speaker, speaker_name, url, userId)

User(id, name, date_joined, email, avatar_url)

Contact(id, type, first_name, last_name, email, phone_number, avatar_url)

SharingInfo(entire_speech, group_id, group_message_id, group_name, landing_offset,
            permission, shared_at, speech_id)

RecentSearch(query, filters, timestamp)

SpeechCache(speech_id, last_access)
```

---

## 7. Analytics Stack

| SDK | Purpose | Bundle ID found |
|---|---|---|
| Amplitude | Product analytics | `com.amplitude.api` |
| RudderStack | Analytics CDP pipeline | `api.rudderlabs.com` |
| Braze | Push + in-app messaging + CRM | `com.braze` |
| Statsig | Feature flags + A/B experiments | `com.statsig.androidsdk` |
| Sprig | In-app surveys | `api.sprig.com` |
| AppsFlyer | Install attribution | `com.appsflyer` |
| Firebase | App measurement | `com.google.firebase` |
| Google Play Install Referrer | Attribution | `com.android.installreferrer` |

---

## 8. Deep Links & Intent Actions

| Intent | Purpose |
|---|---|
| `com.aisense.otter.intent.action.RECORD` | Start recording |
| `com.aisense.otter.intent.action.IMPORT` | Import audio file |
| `com.aisense.otter.intent.action.PAUSE` | Pause recording |
| `com.aisense.otter.intent.action.RESUME` | Resume recording |
| `com.aisense.otter.intent.action.PRICING` | Open pricing screen |
| `com.aisense.otter.intent.action.VIEW` | View recording |
| `com.aisense.otter.TEAM_INVITATION` | Team invite deep link |
| `com.aisense.otter.SSO_AUTHENTICATION` | Enterprise SSO flow |
| `com.aisense.otter.twofactor.setup` | 2FA setup |
| `com.aisense.otter.connect_calendars_settings` | Calendar integration |
| `com.aisense.otter.connect_cloud_storage` | Cloud storage link |

---

## 9. Billing Flow

```java
// Google Play purchase completes → call backend
POST /api/v1/plan_subscribe_android
  order_id     = googlePlayOrderId       // e.g. GPA.3399-5765-7658-37330
  package_name = "com.aisense.otter"
  product_id   = googlePlayProductId     // SKU e.g. "pro_monthly_v3"
  token        = googlePlayPurchaseToken // from Google Play billing client
```

### Plan Analytics Events Fired
- `AnalyticsMobileTrialAttempt` / `AnalyticsMobileTrialSuccess` / `AnalyticsMobileTrialFail`
- `AnalyticsPurchaseSuccess` with price, currency, SKU
- `AnalyticsCreditCardTrialStart`, `AnalyticsCreditCardTrialSkip`
- `AnalyticsAccountPlanType` enum: `Free`, `Pro`, `Business`, `Enterprise`

---

## 10. VozNota Implementation Map

| Otter Pattern | VozNota Implementation |
|---|---|
| `speech_start → WebSocket → speech_finish` | Same flow, replace WS with Amazon Transcribe Streaming |
| Room DB schema (21 tables) | Copy schema verbatim — battle-tested structure |
| RecordingState machine | Copy exactly |
| `AudioRecordService` foreground service | Required for background recording — copy pattern |
| `postSound()` multipart audio stream | Replace with `TranscribeStreamingAsyncClient` |
| `get_custom_vocabulary` | Amazon Transcribe custom vocabulary API |
| `applied_speech_template` for AI summaries | Map to Bedrock Claude prompt templates |
| `redo_speaker_match` | Amazon Transcribe `UpdateMedicalVocabulary` / re-run job |
| Resumable S3 upload (`s3UploadData`) | Amazon Transcribe job input = same S3 bucket |
| AI chat session + message tables | Direct copy for Claude on Bedrock AI Chat |
| `plan_subscribe_android` billing flow | Copy exactly — same Google Play receipt format |

### Critical Difference: STT Layer Only
```
Otter:    postSound() → wss://ws.aisense.com → Kaldi (English) → segments
VozNota:  PCM audio  → TranscribeStreamingAsyncClient(pt-BR) → Amazon Transcribe → segments
```

**The Android client code above the STT layer is 100% identical in architecture.**
