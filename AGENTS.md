# AI 개발 워크플로 작업 지침

[공통 개발 지침](https://github.com/han41858/ai-native/blob/main/AGENTS.md)과 [자동화 지침](https://github.com/han41858/ai-native/blob/main/docs/ai-automation.md), [체크리스트](https://github.com/han41858/ai-native/blob/main/docs/ai-automation-checklist.md)를 따릅니다. [외부 상태](https://github.com/han41858/ai-native/blob/main/docs/ai-automation-state.md)와 [사용량](https://github.com/han41858/ai-native/blob/main/docs/ai-automation-usage.md)의 호환성을 유지합니다.

- 상태·권한·실행 순서·복구를 변경할 때 [엔진 검토 지침](docs/engine-review.md)에서 관련 경로와 반례를 확인합니다.
- 공통 장애는 민감 정보를 제거한 재현 입력과 기대 결과를 테스트에 먼저 추가합니다. 두 예제의 검증 명령과 머지 정책이 다르다는 점을 유지합니다.
- 후보 소스는 보호된 실행의 명령으로 실행하지 않습니다. 공급자 원문, 원본 검사 로그와 자격 증명을 기록하지 않습니다.
- 실행 정의·표시 이름·필수 검사·버전·설정 계약을 변경하면 [연동 목록](docs/adoption.md)과 설치 검사, 복귀 절차를 함께 확인합니다. 호출부·설치 검사·설정 계약 변경 시 [제품 호환성 검토](docs/engine-review.md#호출부-변경-전-제품-호환성-확인)를 따릅니다.
- `npm run format`, `TEST_DOCKER=1 npm run check`와 CI의 actionlint 명령을 사용합니다. 실제 공급자 호출이나 프로젝트 도입은 별도 승인을 받습니다.
- 다른 저장소는 읽기 전용으로 참고합니다. 변경·머지·릴리스는 해당 작업에 대한 명시적인 요청이 있을 때만 진행합니다.
