"""
Usage reporting endpoints.

Read-only views over the DynamoDB usage table populated by
backend/core/usage_tracker.py -- per-user, per-session, per-message spend.
"""

import logging

from fastapi import APIRouter, HTTPException, Query

from ..core.usage_tracker import get_usage_tracker

logger = logging.getLogger(__name__)

router = APIRouter()


@router.get("/usage/{user_id}")
async def get_user_usage(
    user_id: str,
    session_id: str | None = Query(None, description="Optional session ID to filter by"),
):
    """
    Get usage records for a user, optionally scoped to a single session.

    Args:
        user_id: The user ID (Cognito sub)
        session_id: Optional session ID filter

    Returns:
        Usage records plus the aggregate cost across them.

    Raises:
        HTTPException: If the query fails
    """
    try:
        tracker = get_usage_tracker()
        return tracker.query_user_usage(user_id, session_id)
    except Exception as e:
        logger.error(f"Failed to query usage for user {user_id}: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=f"Failed to query usage: {str(e)}")


@router.get("/usage/{user_id}/summary")
async def get_user_usage_summary(user_id: str):
    """
    Get a per-session and per-model cost summary for a user.

    Args:
        user_id: The user ID (Cognito sub)

    Returns:
        Totals broken down by session and by model.

    Raises:
        HTTPException: If the query fails
    """
    try:
        tracker = get_usage_tracker()
        result = tracker.query_user_usage(user_id)

        by_session: dict[str, dict] = {}
        by_model: dict[str, dict] = {}

        for item in result["items"]:
            session_id = item.get("session_id", "unknown")
            model = item.get("model") or "unknown"
            cost = float(item.get("cost_usd", 0))

            session_entry = by_session.setdefault(
                session_id,
                {"session_id": session_id, "cost_usd": 0.0, "turns": 0, "messages": set()},
            )
            session_entry["cost_usd"] += cost
            session_entry["turns"] += 1
            session_entry["messages"].add(item.get("message_seq"))

            model_entry = by_model.setdefault(model, {"model": model, "cost_usd": 0.0, "turns": 0})
            model_entry["cost_usd"] += cost
            model_entry["turns"] += 1

        sessions = [
            {
                "session_id": entry["session_id"],
                "cost_usd": round(entry["cost_usd"], 6),
                "turns": entry["turns"],
                "message_count": len(entry["messages"]),
            }
            for entry in by_session.values()
        ]
        sessions.sort(key=lambda s: s["cost_usd"], reverse=True)

        models = [
            {"model": entry["model"], "cost_usd": round(entry["cost_usd"], 6), "turns": entry["turns"]}
            for entry in by_model.values()
        ]
        models.sort(key=lambda m: m["cost_usd"], reverse=True)

        return {
            "user_id": user_id,
            "total_cost_usd": round(result["total_cost_usd"], 6),
            "session_count": len(sessions),
            "turn_count": result["item_count"],
            "by_session": sessions,
            "by_model": models,
        }
    except Exception as e:
        logger.error(f"Failed to summarize usage for user {user_id}: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=f"Failed to summarize usage: {str(e)}")
