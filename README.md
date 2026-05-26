# 리오더자동발주

의류 브랜드 리오더 발주 자동화 시스템  
작업지시서 이미지 → Gemini Vision AI 분석 → 발주 계산 → 업체별 발주문구 생성

---

## ⚠️ 중요: 이 파일을 직접 열지 마세요

`index.html` 파일을 **더블클릭해서 직접 열면 작동하지 않습니다.**

반드시 아래 방법으로 **로컬 서버를 실행**한 뒤 브라우저에서 접속해야 합니다.

---

## 🚀 빠른 시작

### 1. 패키지 설치

```bash
npm install
```

### 2. 환경변수 설정

프로젝트 루트에 `.env` 파일을 생성하고 Gemini API Key를 입력하세요.

```bash
# .env.example을 복사해서 .env 만들기
cp .env.example .env
```

`.env` 파일 내용:
```
GEMINI_API_KEY=여기에_실제_Gemini_API_Key를_입력
PORT=3000
```

> **Gemini API Key 발급**: https://aistudio.google.com/apikey

### 3. 서버 실행

```bash
# 개발 모드 (파일 변경 시 자동 재시작, Node.js 18+ 필요)
npm run dev

# 또는 일반 실행
npm start
```

### 4. 브라우저 접속

```
http://localhost:3000
```

---

## 📁 프로젝트 구조

```
reorder-project/
├── server.js          ← Express 서버 + Gemini API 프록시
├── package.json
├── .env               ← API Key (직접 생성, git에 올리지 말것!)
├── .env.example       ← 환경변수 예시
├── .gitignore
└── public/
    └── index.html     ← 프론트엔드 앱 (모든 UI)
```

---

## 🔌 API 엔드포인트

### `POST /api/analyze-workorder`

작업지시서 이미지를 분석하여 제품 정보를 추출합니다.

**요청** (multipart/form-data):
| 필드 | 타입 | 설명 |
|------|------|------|
| `image` | File | 작업지시서 이미지 (JPG, PNG, WEBP, PDF) |
| `model` | string | Gemini 모델명 (기본값: `gemini-2.5-flash`) |

**성공 응답**:
```json
{
  "ok": true,
  "parsed": { "product": {...}, "materials": [...], "trims": [...] },
  "rawText": "Gemini 원문 텍스트",
  "rawResponse": { "Gemini 전체 응답" },
  "model": "gemini-2.5-flash",
  "elapsedMs": 1234
}
```

**에러 응답**:
```json
{
  "ok": false,
  "error": "에러 메시지",
  "detail": "상세 원인",
  "status": 400
}
```

---

## 🧠 지원 Gemini 모델

| 모델 | 특징 |
|------|------|
| `gemini-2.5-flash` | 기본값, 빠르고 저렴 |
| `gemini-2.5-pro` | 높은 정확도 |
| `gemini-1.5-pro` | 안정적 |
| `gemini-1.5-flash` | 경량 |

---

## 🛠️ 트러블슈팅

### "Failed to fetch" 에러
→ 서버가 실행 중인지 확인하세요: `npm run dev`  
→ `index.html`을 직접 열지 말고 `http://localhost:3000` 으로 접속하세요

### "GEMINI_API_KEY가 .env에 없습니다"
→ `.env` 파일을 생성하고 실제 API Key를 입력하세요  
→ 서버를 재시작하세요 (`Ctrl+C` 후 `npm run dev`)

### HTTP 429 (Too Many Requests)
→ API 요청 한도 초과. 잠시 후 재시도하세요  
→ 무료 티어 한도: https://ai.google.dev/pricing

### HTTP 400 (Bad Request)
→ 이미지 형식이 지원되지 않을 수 있습니다 (JPG, PNG, WEBP, PDF 지원)  
→ 파일 크기가 20MB를 초과하면 업로드 실패합니다

---

## 🔒 보안

- API Key는 `.env` 파일에만 저장하고 **절대 코드에 직접 넣지 마세요**
- `.env`는 `.gitignore`에 포함되어 있어 git에 올라가지 않습니다
- 프로덕션 배포 시: Netlify Functions, Vercel API Route, Railway 등 사용 권장
