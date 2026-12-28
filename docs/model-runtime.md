# 공통 모델 실행 모듈

Node.js 24에서 검토한 전체 커밋 SHA로 소스를 고정하고 `src/model/runtime.mjs`를 가져옵니다. 체크아웃과 `node_modules` 설치 경로에서 모두 불러올 수 있으며 실행 시 추가 패키지는 필요하지 않습니다. 자동 개발 Action의 모델 구성은 [모델 프로필](configuration.md#모델-프로필)로 정하며 이 모듈의 호출 규격과 별개입니다. 새 모듈에서만 xAI를 선택할 수 있습니다. 연동을 취소하려면 호출부에서 해당 모듈 사용을 중지하거나 이전 검증 버전으로 복귀합니다.

## 단일 분석

`runStructured`에 다음 옵션을 전달합니다.

- 신뢰하는 호출부에서 `provider`(openai, anthropic, xai), `model`, 해당 공급자의 `key` 하나만 전달합니다. 공급자별 고정 주소로 요청하며 리디렉션을 거부합니다. 저장소 토큰과 다른 공급자 키는 전달하지 않습니다.
- `instructions`와 `input`은 각각 고정 지침과 검증할 입력 문자열입니다. 도구를 등록하지 않습니다. OpenAI와 xAI Responses에는 저장 비활성화를 요청합니다. 민감 자료는 전송 전에 제외합니다.
- `schema`는 선택한 모델이 지원하는 객체 JSON Schema입니다. 필수 로컬 함수 `validate(value)`에서 필드, 형식, 허용 값과 업무 근거를 검증해 참을 반환해야 합니다. 성공 시 `{value, usage}`를 반환합니다. 불완전한 결과, 도구 호출, 형식 오류는 원문 없이 거부합니다. 결과를 명령이나 쓰기 권한으로 해석하지 않습니다.
- `limits` 기본값은 직렬화 입력 `inputBytes` 524288, `outputTokens` 4096, 시도별 `requestTimeout` 120000ms, `idleTimeout` 30000ms입니다. xAI의 출력 제한은 표시되는 토큰에만 적용됩니다. 추론 비용을 포함한 지출 상한은 별도 관리합니다.
- `beforeCall({provider, model, inputBytes})`에서 매 시도 전에 예산을 확인하고 한도 초과 시 예외로 중지합니다. 결제 오류를 제외한 429·503·529는 대기 시간이 10초 이내일 때 한 번만 재시도합니다. 응답 수신 여부가 불명확한 통신 오류는 재전송하지 않습니다.
- `afterCall(row)` 또는 `usageTracker`로 실패와 재시도를 포함해 집계합니다. 반환된 usage는 마지막 응답만 포함합니다. complete는 응답 수신 완료를 나타내며 업무 성공은 로컬 검증 후 판정합니다. 스트림은 종료 이벤트를 끝까지 받은 경우에만 완료로 집계합니다. Claude가 `end_turn`이나 `tool_use`로 끝났는데 닫히지 않은 콘텐츠 블록이 있거나, 이미 시작한 블록을 다시 시작하거나, 열려 있지 않은 블록의 데이터를 보내면 통신 오류로 처리합니다. 모의시험의 request 주입은 신뢰하는 테스트 코드에서만 사용합니다.

## 비용 추정

`estimateCost(provider, usage, rates)`에 각 시도의 숫자 사용량과 해당 모델·입력 구간의 백만 토큰당 USD 단가(input, read, write, output)를 전달합니다. 일반 입력, 캐시 읽기·쓰기, 출력을 구분합니다. OpenAI의 추론은 출력에 포함하며 캐시 쓰기와 읽기의 중복 범위가 불확실하면 추정을 보류합니다. Anthropic의 write는 사용한 캐시 기간에 맞는 단가를 전달합니다. [xAI Responses](https://docs.grok.com/developers/rest-api-reference/inference/responses)의 출력과 추론은 별도로 합산하고 보고된 총량과 대조합니다.

사용량·단가 누락 또는 합계 불일치로 undefined가 반환되면 비용 미확인으로 남깁니다. 예산에서 0으로 처리하지 않습니다. 도구 비용, 월별 한도와 동시 실행 간 예약·정산은 호출부에서 관리합니다. 추정치는 공급자의 실제 청구액과 구분합니다.
