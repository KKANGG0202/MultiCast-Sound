# MultiCast Sound

MultiCast TTS 확장을 위한 실리태번 **서버 플러그인**이에요. (선택 설치)

실리태번 서버에는 ElevenLabs의 **효과음 모델**과 **음악 모델**로 가는 길이 없어요. 이 플러그인이 그 길을 만들어 줘요.

- **효과음**: MultiCast TTS가 "파일이 없는 효과음"을 목소리 흉내 대신 효과음 모델로 만들어요.
- **음악** (1.1.0부터): 🎙️ 대사 스튜디오에서 분위기를 적으면 음악이 나와요. 저장해 두면 채팅에서 장면 배경음악으로 깔려요.
- **노래 공장** (1.2.0부터): 🎤 노래 공장에서 노래를 만들고, 부르는 목소리를 고른 목소리로 바꿔요. 노래의 보컬과 반주를 나누는 길, 목소리를 바꿔 주는 외부 서비스로 가는 길을 만들어 줘요.

- 화면은 따로 없어요. 설정과 재생은 전부 MultiCast TTS 안에서 해요.
- 안 깔아도 MultiCast TTS는 지금처럼 그대로 돼요.

## 설치

1. 실리태번 폴더의 `config.yaml`을 열어서 아래 줄을 `true`로 바꿔요.

   ```yaml
   enableServerPlugins: true
   ```

2. 실리태번 폴더 안의 `plugins` 폴더에서 받아요.

   ```bash
   cd plugins
   git clone https://github.com/KKANGG0202/MultiCast-Sound
   ```

3. 실리태번 서버를 껐다가 다시 켜요. 서버 창에 아래 줄이 보이면 된 거예요.

   ```
   [MultiCast Sound] v1.2.0 ready
   ```

4. MultiCast TTS 설정 → 🔔 효과음 → **연결 확인**을 눌러요. "연결됨"이 뜨면 "없는 소리를 효과음 모델로 만들기" 스위치가 나타나요.

Termux도 같아요. 실리태번 폴더로 들어가서 2번 명령을 그대로 치면 돼요.

## 업데이트

실리태번이 켜질 때 `plugins` 폴더의 플러그인을 자동으로 업데이트해요. (`config.yaml`의 `enableServerPluginsAutoUpdate`가 켜져 있을 때)
직접 하려면 플러그인 폴더에서 `git pull`을 치면 돼요.

## 지우기

`plugins` 폴더에서 `MultiCast-Sound` 폴더를 지우고 서버를 다시 켜요.

## 키와 비용

- ElevenLabs 키는 실리태번에 이미 저장해 둔 것을 **서버 안에서만** 읽어요. 브라우저로 보내거나 따로 저장하지 않아요.
- 효과음과 음악을 만들 때마다 ElevenLabs 크레딧을 써요. 한 번 만든 소리는 MultiCast TTS가 저장해 두고 다시 써요.
- 음악은 한 번에 하나씩, 최대 3분까지 만들어요.
- 노래 공장에서 목소리를 바꿀 때 Hugging Face 키가 없으면 맛보기로 하루 1~2곡쯤 돼요. 무료로 가입해서 키(Access Token · Read)를 넣으면 더 많이 돼요. 이 키도 실리태번에 저장해 두고 **서버 안에서만** 읽어요.
- 목소리를 바꿀 때 노래의 보컬과 목소리 샘플이 Hugging Face의 변환 서비스로 전송돼요. 사용 권한이 있는 목소리만 써 주세요.
- 요청은 `api.elevenlabs.io`와 `*.hf.space`(Hugging Face)로만 보내요. Hugging Face 키는 `*.hf.space`로만 보내요.

## 안 될 때

| 증상 | 확인할 것 |
|---|---|
| "플러그인을 찾지 못했어요" | `config.yaml`의 `enableServerPlugins`가 `true`인지, 서버를 다시 켰는지, 폴더가 `plugins` 안에 있는지 |
| "저장된 ElevenLabs 키가 없어요" | MultiCast TTS 🔑 시작하기에서 키를 넣었는지 |
| HTTP 401 | 키가 틀렸거나 만료됨 |
| HTTP 402 | 크레딧이 모자라거나 요금제에서 안 되는 기능 |
| 노래 공장에서 "오늘 무료 사용량을 다 썼어요" | Hugging Face 무료 키의 하루 사용량이 끝남. 다음 날 만들기를 다시 누르면 이어서 해요 |
| 노래 공장에서 변환 서비스가 답이 없음 | 서비스가 꺼져 있을 수 있어요. 🎤 노래 공장 → ⚙️ 변환 서비스 주소에서 다른 주소로 바꿔 보세요 |
| 서버 창에 "could not open SillyTavern's key store" | 실리태번 버전이 너무 다름. 실리태번을 업데이트해 주세요 |

## 라이선스

MIT
