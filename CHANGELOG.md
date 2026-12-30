# 변경 이력

이 문서는 [Keep a Changelog](https://keepachangelog.com/ko/1.1.0/)의 구성을 따릅니다. 버전과 발행은 [엔진 버전 정책](AGENTS.md#엔진-버전과-릴리스)을 따릅니다.

## [Unreleased]

### Changed

- 표준 호환성 검사와 후속 대조 호출부에 `ubuntu-slim`을 사용합니다. 새 엔진으로 갱신할 때 두 호출부의 러너를 함께 전환합니다.

- 게시 전 검사와 회귀 검사의 소요 시간 및 실패 횟수를 작업 요약에 기록합니다. 독립 리뷰에는 후보의 게시 전 검사 결과와 후속 CI 요구사항을 구분해 제공합니다.

## [3.0.0]

공통 엔진의 첫 정식 버전입니다. 이전에 커밋 SHA로 제공한 변경을 첫 기준선으로 정리합니다.

### Added

- 개발, 격리 검사, 독립 리뷰, 완료, 후속 대조로 이어지는 자동 개발 사이클과 수동 머지 보류, 순차 하위 이슈, 체크포인트 복구를 제공합니다.
- `adaptive`의 한 번 상향과 후보 인계·독립 재개발을 지원합니다. `fast`, `balanced`, 병렬 리뷰의 `quality`도 선택할 수 있습니다.
- GitHub REST·GraphQL 전송, 모델 사용량·비용, adaptive 전략과 복구 성과를 기록합니다.
- 합성 과제의 통합 벤치마크, 엔진 기준·후보 비교, 고정 엔진으로 자기 개발을 검증하는 절차를 제공합니다.

### Changed

- 새 승인에서 `modelProfile`을 생략하면 `adaptive`를 적용합니다. 신규 개발과 리뷰는 OpenAI 모델을 사용합니다. 이전 교차 공급자 작업은 원래 승인 구성과 필요한 키를 유지합니다.
- 표준 후속 대조는 이벤트와 수동 실행을 사용합니다. 중앙 동기화의 변경 모드는 별도 승인과 저장소 변수 `SYNC_ENABLED=true`를 확인해야 합니다.
- 설치와 갱신은 검증된 전체 SHA를 고정합니다. 프로젝트 설정 버전은 `2`이며 체크포인트와 외부 상태 규격은 별도로 관리합니다.

### Removed

- 신규 Claude 전용 개발 라벨과 신규 `legacy` 프로필 선택을 폐지했습니다. 이전 호출부와 실행 처리 순서는 [모델 프로필 전환](docs/updates.md#모델-프로필-전환)을 따릅니다.
- 엔진의 전용 경계 조건 검사를 제거했습니다. 설정에 남아 있는 `boundaryChecks`와 `boundaryRuntime`은 무시합니다. 경계 조건은 프로젝트 테스트와 필수 CI에서 검증합니다.

[Unreleased]: https://github.com/han41858/ai-dev-workflows/compare/v3.0.0...main
[3.0.0]: https://github.com/han41858/ai-dev-workflows/releases/tag/v3.0.0
