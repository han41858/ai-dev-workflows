# 외부 프리뷰와 선행 관계 변경 신호

이 예제는 `dev`를 보호된 기본 브랜치로 사용합니다. `ai:manual-merge`와 `preview`는 이슈에서 각각 승인 해제를 기다립니다.

직접 게시자는 현재 PR HEAD의 `Preview` 배포와 성공 상태, 허용된 `preview.example.com` 링크가 GitHub에서 조회된 후 해당 저장소의 `POST /repos/{owner}/{repo}/dispatches`에 다음 JSON을 한 번 보냅니다.

```json
{ "event_type": "ai-preview-ready-v1" }
```

선행 관계를 편집하는 도구는 저장 후 같은 API에 다음 신호를 보냅니다.

```json
{ "event_type": "ai-dependencies-changed-v1" }
```

송신은 해당 저장소의 Contents 쓰기 권한을 가진 신뢰한 서비스에서만 수행합니다. 후보 코드나 PR 검사에 송신 토큰을 제공하지 않습니다. 수신자는 `client_payload`를 사용하지 않으며, 저장소 전체의 현재 증빙과 서명 상태를 다시 읽습니다. [수동 복구 및 검증 계약](../../docs/operations.md#후속-작업-대조)을 참고하세요.
