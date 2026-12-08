"""
Paperdana 簡易字典 애드온 생명주기 훅 및 상태 보고 모듈.
"""

from pathlib import Path
from typing import Any, Dict

from backend.addons.sdk import Sdk


def on_install(sdk: Sdk) -> None:
    """애드온 최초 설치 시 기본 설정값을 초기화합니다."""
    if not sdk.settings.get("auto_selection_tooltip"):
        sdk.settings.set("auto_selection_tooltip", "true")
    if not sdk.settings.get("record_history"):
        sdk.settings.set("record_history", "true")


def on_enable(sdk: Sdk) -> None:
    """애드온 활성화 시 호출됩니다."""
    pass


def on_disable(sdk: Sdk) -> None:
    """애드온 비활성화 시 호출됩니다."""
    pass


def on_uninstall(sdk: Sdk, delete_library_data: bool = False) -> None:
    """애드온 삭제 시 호출됩니다. delete_library_data가 True면 서재 내 애드온 데이터를 정리합니다."""
    if not delete_library_data:
        return
    if hasattr(sdk, "delete_library_data"):
        sdk.delete_library_data()
        return
    data_dir = Path(sdk.library_dir(create=False)) / "data"
    for name in ("vocab", "history"):
        f = data_dir / f"{name}.json"
        if f.is_file():
            f.unlink(missing_ok=True)


def status(sdk: Sdk) -> Dict[str, Any]:
    """애드온 카드 상태. 별도 설정이나 외부 연결이 필요 없으므로 항상 준비됨 상태입니다."""
    return {"state": "ready"}
