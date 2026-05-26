// ================================================================
// 리오더자동발주 — Express 서버
// ================================================================
// 역할:
//   1. public/ 폴더의 index.html을 정적 파일로 서빙
//   2. POST /api/analyze-workorder — Gemini Vision API 프록시
//      (API Key를 서버에서만 사용해 브라우저에 노출하지 않음)
// ================================================================

require('dotenv').config();

const express  = require('express');
const multer   = require('multer');
const fetch    = require('node-fetch');
const path     = require('path');

const app  = express();
const PORT = process.env.PORT || 3000;

// ── multer: 메모리 저장 (파일을 디스크에 저장하지 않음) ──────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits:  { fileSize: 20 * 1024 * 1024 }, // 20MB 제한
  fileFilter: (_req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('지원하지 않는 파일 형식입니다. JPG, PNG, WEBP, PDF만 가능합니다.'));
  }
});

// ── 정적 파일 서빙 ────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// ================================================================
// 발주 제외 고정값 항목 (서버 후처리 필터)
// ================================================================
// Gemini가 실수로 포함시키더라도 서버에서 한 번 더 걸러냅니다.
const EXCLUDED_ORDER_ITEMS = [
  '재봉사', '인타록사',
  '패턴비', '패턴 비용',
  '메인라벨', '메인 라벨',
  '케어라벨', '케어 라벨',
  '취급주의라벨', '취급 주의 라벨',
  '가격택', '가격 택',
  '품질보증택', '품질 보증 택',
  '폴리백', 'POLY BAG', 'poly bag',
];

/**
 * 항목명이 제외 키워드를 포함하는지 검사
 * 대소문자 무시, 공백 정규화 후 부분 일치
 */
function isExcludedItem(itemName = '') {
  const normalized = itemName.replace(/\s+/g, ' ').trim().toLowerCase();
  return EXCLUDED_ORDER_ITEMS.some(kw => normalized.includes(kw.toLowerCase()));
}

/**
 * materials / trims 배열에서 제외 항목을 분리
 * 반환: { kept: [...], excluded: [{ itemName, reason }] }
 */
function filterExcludedItems(items = []) {
  const kept     = [];
  const excluded = [];
  for (const item of items) {
    if (isExcludedItem(item.itemName)) {
      excluded.push({ itemName: item.itemName, reason: '고정값 발주 제외 항목' });
    } else {
      kept.push(item);
    }
  }
  return { kept, excluded };
}

// ================================================================
// Gemini 작업지시서 분석 프롬프트 (v3 — 담당자·거래처그룹 강화)
// ================================================================
const WORK_ORDER_PROMPT = `너는 의류 생산 작업지시서를 읽는 전문 MD 보조 AI야.
업로드된 작업지시서 이미지를 분석해서 리오더 발주 계산에 필요한 원단/부자재 정보만 추출해줘.

반드시 이미지에 실제로 보이는 값만 추출해. 보이지 않는 값은 절대 추측하지 마.

════════════════════════════════════════
상품 기본정보 추출 규칙
════════════════════════════════════════
- STYLE NO 아래 값 → styleCode
- 상품명 아래 값 → productName
- 작업처 아래 값 → factoryName
- 작업지시서 우측 상단의 "담당" 아래에 적힌 사람 이름 → managerName
  예: "담당" 셀 아래에 "박정은"이 있으면 managerName: "박정은"
  담당자가 보이지 않으면 빈 문자열로 둬.
- SIZE 표 상단의 숫자들(예: 100, 110, 120, 130, 140) → sizeRange 배열
- 납기일자, 납품예정일, 생산이관일은 추출하지 않아도 됨 → dueDate는 빈 문자열로 둬.

════════════════════════════════════════
거래처(supplierName) + 거래처 그룹 추출 규칙 ← 가장 중요
════════════════════════════════════════
작업지시서에는 거래처명이 두 가지 방식으로 적혀 있어.

방식 1: 우측 표의 "거래처" 컬럼에 직접 적혀 있는 경우
→ 해당 값을 supplierName으로 사용.

방식 2: 표에는 없고, 작업지시서 하단 메모/비고 영역에 따로 적혀 있는 경우
→ 하단 영역을 반드시 스캔해서 각 품목명(주원단 A, 배색B, 리본 등)과 매칭해야 해.
→ 예: 하단에 "주원단 A" 아래 또는 옆에 "준나"가 있으면 주원단 A의 supplierName = "준나"
→ 예: 하단에 "배색B" 아래에 "최병희 이사님 010-xxxx-xxxx"가 있으면
     supplierName = "최병희 이사님", memo에 전화번호 포함 전체 원문 추가
→ 전화번호·담당자명·거래처명이 섞여 있으면 supplierName에는 사람/거래처 이름,
   memo에는 전화번호 등 나머지 정보를 저장해.
→ 하단 메모에서 거래처를 추출했으면 memo에 "하단 메모에서 거래처명 추출"도 함께 추가해.
→ 거래처를 특정할 수 없으면 supplierName은 ""로 두고 warnings에 "거래처명 확인 필요: [품목명]" 추가.

거래처 그룹 인식 규칙 (supplierGroupKey):
- 하단 메모에서 여러 품목명이 같은 영역 안에 함께 묶여 있으면 같은 거래처 그룹으로 판단해.
- 예: "주원단 A" / "배색B"가 같은 칸 또는 같은 영역에 나열되고,
     그 아래에 "준나 / 최병희 이사님 / 010..." 이 있으면
     주원단 A와 배색B 모두 supplierName = "준나", supplierGroupKey = "준나" 로 저장해.
- supplierGroupKey는 거래처 그룹을 식별하는 키야. 공백 없이 단순하게 작성해.
  예: "준나", "리본업체", "미지정"
- 같은 거래처 그룹이면 반드시 동일한 supplierGroupKey를 써야 해.
- 그룹 관계가 불분명하면 supplierGroupKey는 supplierName과 동일하게 사용해.

════════════════════════════════════════
발주 제외 고정값 항목 ← 절대 materials/trims에 넣지 마
════════════════════════════════════════
아래 항목들은 발주 계산 대상이 아니므로 materials와 trims 배열에 절대 포함하지 마.
대신 excludedItems 배열에 넣어.

제외 항목 (유사 표현 모두 포함):
재봉사, 인타록사, 패턴비, 패턴 비용,
메인라벨, 메인 라벨, 케어라벨, 케어 라벨,
취급주의라벨, 취급 주의 라벨,
가격택, 가격 택, 품질보증택, 품질 보증 택,
폴리백, POLY BAG, poly bag

════════════════════════════════════════
실제 발주 대상 항목 추출 규칙
════════════════════════════════════════
우측 표의 "품목" 컬럼을 기준으로 원단과 부자재를 구분해.

type = "fabric" (원단):
주원단, 배색, 싱글, 립, rib, 다이마루, 면, 모달, 스판, 니트, 거즈,
자카드, 코듀로이, 데님, 옥스퍼드, 트윌, 기타 천 소재 느낌의 이름

type = "trim" (부자재):
리본, 단추, 지퍼, 밴드, 테이프, 와펜, 고무줄, 스냅, 후크, 링, 끈,
핀, 버클, 벨크로, 바이어스, 심지, 솜, 기타 부자재

각 항목 추출 세부 규칙:
- itemName: 품목명 (예: 20수 싱글, 1*1 rib, 리본)
- supplierName: 거래처명 (위 거래처 추출 규칙 적용)
- supplierGroupKey: 거래처 그룹 키 (같은 업체면 동일한 값)
- color: 색상 (예: #아이보리, #314핑크, IVORY, PINK)
- consumption: 요척 숫자만 (예: 0.248y → 0.248)
- unit: 단위만 (예: 0.248y → "Y", 4ea → "EA")
- memo: 규격, 전화번호, 추가 비고

요척 단위 변환 예시:
- 0.248y 또는 0.248Y → consumption: 0.248, unit: "Y"
- 0.015y → consumption: 0.015, unit: "Y"
- 4ea 또는 4EA → consumption: 4, unit: "EA"
- 0.53YD → consumption: 0.53, unit: "YD"

컬러가 여러 개일 때:
- 같은 품목에 컬러가 여러 개이면 각 컬러를 별도 행으로 분리해서 materials/trims에 넣어.
- 예: 20수 싱글이 아이보리/핑크 2가지이면 각각 별도 항목으로.
- 분리된 항목들은 모두 동일한 supplierGroupKey를 써야 해.

════════════════════════════════════════
반환 JSON 구조 (설명 없이 JSON만 반환)
════════════════════════════════════════

{
  "product": {
    "productName": "",
    "styleCode": "",
    "factoryName": "",
    "managerName": "",
    "season": "",
    "colors": [],
    "sizeRange": [],
    "dueDate": "",
    "notes": ""
  },
  "materials": [
    {
      "type": "fabric",
      "supplierName": "",
      "supplierGroupKey": "",
      "itemName": "",
      "color": "",
      "consumption": "",
      "unit": "",
      "memo": ""
    }
  ],
  "trims": [
    {
      "type": "trim",
      "supplierName": "",
      "supplierGroupKey": "",
      "itemName": "",
      "color": "",
      "consumption": "",
      "unit": "",
      "memo": ""
    }
  ],
  "excludedItems": [
    {
      "itemName": "",
      "reason": "고정값 발주 제외 항목"
    }
  ],
  "rawText": "",
  "warnings": []
}`;

// ================================================================
// 헬퍼: Gemini 응답 텍스트에서 JSON 안전 추출
// ================================================================
function extractJsonSafe(text) {
  if (!text) return null;

  // 1차: 직접 파싱
  try { return JSON.parse(text.trim()); } catch {}

  // 2차: ```json ... ``` 코드블록
  const blockMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (blockMatch) {
    try { return JSON.parse(blockMatch[1].trim()); } catch {}
  }

  // 3차: 첫 번째 { ... } 패턴
  const objMatch = text.match(/\{[\s\S]*\}/);
  if (objMatch) {
    try { return JSON.parse(objMatch[0]); } catch {}
  }

  return null;
}

// ================================================================
// POST /api/analyze-workorder
// ================================================================
app.post('/api/analyze-workorder', upload.single('image'), async (req, res) => {
  const startTime = Date.now();

  // ── 0. API Key 체크 ───────────────────────────────────────────
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === '여기에_실제_API_KEY를_입력하세요') {
    console.error('[GEMINI] ❌ GEMINI_API_KEY가 .env에 설정되지 않았습니다.');
    return res.status(500).json({
      ok:     false,
      error:  'GEMINI_API_KEY가 .env에 없습니다',
      detail: '.env 파일에 GEMINI_API_KEY=<실제키> 를 추가하고 서버를 재시작하세요.',
      status: 500
    });
  }

  // ── 1. 이미지 파일 체크 ────────────────────────────────────────
  if (!req.file) {
    return res.status(400).json({
      ok:     false,
      error:  '작업지시서 이미지를 먼저 업로드해주세요',
      detail: 'multipart/form-data의 "image" 필드가 비어 있습니다.',
      status: 400
    });
  }

  // ── 2. 모델 선택 ──────────────────────────────────────────────
  const model = (req.body.model || 'gemini-2.5-flash').trim();
  const ALLOWED_MODELS = [
    'gemini-2.5-flash',
    'gemini-2.5-pro',
    'gemini-1.5-pro',
    'gemini-1.5-flash',
    'gemini-2.0-flash',
  ];
  const safeModel = ALLOWED_MODELS.includes(model) ? model : 'gemini-2.5-flash';

  console.log(`\n[GEMINI] ▶ 분석 시작`);
  console.log(`  모델    : ${safeModel}`);
  console.log(`  파일명  : ${req.file.originalname}`);
  console.log(`  파일크기: ${(req.file.size / 1024).toFixed(1)} KB`);
  console.log(`  MIME    : ${req.file.mimetype}`);

  // ── 3. 이미지 → base64 변환 ────────────────────────────────────
  const base64Image = req.file.buffer.toString('base64');

  // ── 4. Gemini API 호출 ────────────────────────────────────────
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${safeModel}:generateContent?key=${apiKey}`;

  const geminiBody = {
    contents: [{
      parts: [
        { text: WORK_ORDER_PROMPT },
        {
          inline_data: {
            mime_type: req.file.mimetype,
            data:      base64Image
          }
        }
      ]
    }],
    generationConfig: {
      temperature:      0.1,
      responseMimeType: 'application/json'
    }
  };

  let geminiRes;
  try {
    geminiRes = await fetch(endpoint, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(geminiBody)
    });
  } catch (fetchErr) {
    // 네트워크 오류 (DNS 실패, 연결 거부 등)
    console.error('[GEMINI] ❌ fetch 네트워크 오류:', fetchErr.message);
    return res.status(502).json({
      ok:     false,
      error:  'Gemini API 네트워크 오류',
      detail: fetchErr.message,
      status: 502
    });
  }

  // ── 5. HTTP 오류 처리 ─────────────────────────────────────────
  const geminiRaw = await geminiRes.text();
  console.log(`[GEMINI] HTTP 상태: ${geminiRes.status}`);

  if (!geminiRes.ok) {
    console.error('[GEMINI] ❌ API 오류 응답:\n', geminiRaw);
    let detail = geminiRaw;
    try {
      const errJson = JSON.parse(geminiRaw);
      detail = errJson?.error?.message || geminiRaw;
    } catch {}
    return res.status(geminiRes.status).json({
      ok:          false,
      error:       `Gemini API 오류 (HTTP ${geminiRes.status})`,
      detail:      detail,
      status:      geminiRes.status,
      rawResponse: geminiRaw
    });
  }

  // ── 6. 응답 파싱 ──────────────────────────────────────────────
  let geminiJson;
  try {
    geminiJson = JSON.parse(geminiRaw);
  } catch (e) {
    console.error('[GEMINI] ❌ 응답 JSON 파싱 실패:', geminiRaw.slice(0, 300));
    return res.status(502).json({
      ok:     false,
      error:  'Gemini 응답을 JSON으로 파싱할 수 없습니다',
      detail: geminiRaw.slice(0, 1000),
      status: 502
    });
  }

  // candidates 비어있음 체크 (safety filter 등)
  if (!geminiJson.candidates || geminiJson.candidates.length === 0) {
    const blockReason = geminiJson.promptFeedback?.blockReason || '알 수 없는 이유';
    console.error('[GEMINI] ❌ candidates 없음, blockReason:', blockReason);
    return res.status(400).json({
      ok:          false,
      error:       `Gemini 응답이 비어 있습니다 (blockReason: ${blockReason})`,
      detail:      JSON.stringify(geminiJson, null, 2),
      status:      400,
      rawResponse: geminiJson
    });
  }

  const rawText = geminiJson.candidates[0]?.content?.parts?.[0]?.text || '';
  if (!rawText) {
    console.error('[GEMINI] ❌ 응답 텍스트 없음:', JSON.stringify(geminiJson).slice(0, 300));
    return res.status(502).json({
      ok:          false,
      error:       'Gemini 응답에서 텍스트를 찾을 수 없습니다',
      detail:      JSON.stringify(geminiJson, null, 2),
      status:      502,
      rawResponse: geminiJson
    });
  }

  console.log(`[GEMINI] ✅ rawText 길이: ${rawText.length}자`);

  // ── 7. rawText → JSON 파싱 ────────────────────────────────────
  const parsed = extractJsonSafe(rawText);
  if (!parsed) {
    console.error('[GEMINI] ❌ JSON 파싱 실패. rawText 앞부분:\n', rawText.slice(0, 400));
    return res.status(502).json({
      ok:     false,
      error:  'Gemini 응답을 JSON으로 파싱하지 못했습니다',
      detail: `rawText:\n${rawText}`,
      status: 502
    });
  }

  // ── 8. 후처리 필터: 고정값 제외 항목 분리 ────────────────────
  const materialFilter = filterExcludedItems(parsed.materials || []);
  const trimFilter     = filterExcludedItems(parsed.trims     || []);

  // Gemini가 excludedItems에 넣은 것 + 필터로 걸러진 것 합산
  const geminiExcluded  = parsed.excludedItems || [];
  const serverExcluded  = [...materialFilter.excluded, ...trimFilter.excluded];
  const allExcluded     = [
    ...geminiExcluded,
    // 서버 필터에서만 걸린 항목(Gemini가 놓친 것) 추가 (중복 제거)
    ...serverExcluded.filter(se =>
      !geminiExcluded.some(ge => ge.itemName === se.itemName)
    )
  ];

  // 필터링된 결과로 parsed 업데이트
  const filteredParsed = {
    ...parsed,
    materials:     materialFilter.kept,
    trims:         trimFilter.kept,
    excludedItems: allExcluded,
  };

  const elapsed = Date.now() - startTime;
  console.log(`[GEMINI] ✅ 분석 완료 (${elapsed}ms)`);
  console.log(`  원단    : ${filteredParsed.materials.length}건`);
  console.log(`  부자재  : ${filteredParsed.trims.length}건`);
  console.log(`  제외 항목: ${allExcluded.length}건 →`, allExcluded.map(e => e.itemName).join(', ') || '없음');
  if ((parsed.warnings||[]).length > 0) {
    console.log(`  경고    : ${parsed.warnings.length}건 →`, parsed.warnings.join(' | '));
  }

  // ── 9. 성공 응답 반환 ─────────────────────────────────────────
  return res.json({
    ok:          true,
    parsed:      filteredParsed,
    rawText:     rawText,
    rawResponse: geminiJson,
    model:       safeModel,
    elapsedMs:   elapsed
  });
});

// ── multer 파일 크기/형식 에러 핸들러 ────────────────────────────
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError || err.message) {
    return res.status(400).json({
      ok:     false,
      error:  '파일 업로드 오류',
      detail: err.message,
      status: 400
    });
  }
  res.status(500).json({ ok: false, error: '서버 오류', detail: String(err), status: 500 });
});

// ── SPA fallback: 모든 GET → index.html ──────────────────────────
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── 서버 시작 ─────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log('\n====================================================');
  console.log('  리오더자동발주 서버 시작');
  console.log(`  URL  : http://localhost:${PORT}`);
  console.log(`  포트 : ${PORT}`);
  console.log(`  GEMINI_API_KEY: ${process.env.GEMINI_API_KEY ? '✅ 설정됨' : '❌ 없음 (.env 확인 필요)'}`);
  console.log('====================================================\n');
});
