"""
Usage tracking for agent sessions.

Records per-assistant-turn usage (model, cost, token counts) to DynamoDB so that
spend can be attributed per user, per session, per message.

Table layout (single table, composite key):
    pk = USER#{user_id}
    sk = SESSION#{session_id}#MSG#{message_seq:06d}#TURN#{turn_seq:03d}

Querying:
    - all usage for a user:            pk = USER#<id>
    - all usage for one session:       pk = USER#<id>, sk begins_with SESSION#<sid>#
    - all turns of one user message:   pk = USER#<id>, sk begins_with SESSION#<sid>#MSG#000002#

Environment Variables:
    - USAGE_TABLE_NAME: DynamoDB table name (default: "claude-agent-usage")
    - AWS_DEFAULT_REGION / AWS_REGION: region for the DynamoDB client
    - ENABLE_USAGE_TRACKING: set to "false"/"0" to disable writes entirely

Cost attribution note:
    The Claude Agent SDK only reports `total_cost_usd` once per user message, on the
    terminal ResultMessage -- individual AssistantMessages carry a `model` but no cost
    or usage. Per-turn items therefore record the model for that turn, and the message
    cost is attributed to the final turn of the message (`is_final_turn=True`), matching
    the "Cost: $x.xxxx" value the web client displays. Summing `cost_usd` across all
    items for a user gives their true total spend with no double counting.
"""

import logging
import os
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, Optional

logger = logging.getLogger(__name__)

DEFAULT_TABLE_NAME = "claude-agent-usage"


def _tracking_enabled() -> bool:
    """Whether usage tracking writes are enabled."""
    return os.environ.get("ENABLE_USAGE_TRACKING", "true").lower() in ("true", "1", "yes")


class UsageTracker:
    """Writes per-turn usage records to DynamoDB."""

    def __init__(self, table_name: Optional[str] = None, region: Optional[str] = None):
        self.table_name = table_name or os.environ.get("USAGE_TABLE_NAME", DEFAULT_TABLE_NAME)
        self.region = (
            region
            or os.environ.get("AWS_DEFAULT_REGION")
            or os.environ.get("AWS_REGION")
            or "us-west-2"
        )
        self._table = None

    @property
    def table(self):
        """Lazily create the boto3 Table resource."""
        if self._table is None:
            import boto3

            self._table = boto3.resource("dynamodb", region_name=self.region).Table(
                self.table_name
            )
        return self._table

    async def record_turn(
        self,
        user_id: Optional[str],
        session_id: str,
        message_seq: int,
        turn_seq: int,
        model: Optional[str],
        cwd: Optional[str] = None,
        project: Optional[str] = None,
        cost_usd: Optional[float] = None,
        usage: Optional[dict[str, Any]] = None,
        num_turns: Optional[int] = None,
        is_final_turn: bool = False,
    ) -> bool:
        """
        Record a single assistant turn.

        Never raises -- usage tracking must not break a user's conversation. Failures
        are logged and reported via the return value.

        Args:
            user_id: Cognito sub of the requesting user (partition key)
            session_id: Agent session ID
            message_seq: 1-based index of the user message within the session
            turn_seq: 1-based index of the assistant turn within that message
            model: Model that served this turn
            cwd: Session working directory
            project: Project name derived from cwd, if any
            cost_usd: Message cost, set only on the final turn
            usage: Token usage dict from the SDK ResultMessage
            num_turns: Total turns the SDK reported for this message
            is_final_turn: True if this is the message's terminal turn

        Returns:
            True if the item was written, False otherwise.
        """
        if not _tracking_enabled():
            return False

        if not user_id:
            # Partition key would be meaningless without a user.
            logger.debug("Skipping usage record: no user_id available")
            return False

        item: dict[str, Any] = {
            "pk": f"USER#{user_id}",
            "sk": f"SESSION#{session_id}#MSG#{message_seq:06d}#TURN#{turn_seq:03d}",
            "user_id": user_id,
            "session_id": session_id,
            "message_seq": message_seq,
            "turn_seq": turn_seq,
            "is_final_turn": is_final_turn,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }

        if model:
            item["model"] = model
        if cwd:
            item["cwd"] = cwd
        if project:
            item["project"] = project
        if num_turns is not None:
            item["num_turns"] = num_turns

        # DynamoDB has no float type -- costs must go in as Decimal.
        if cost_usd is not None:
            item["cost_usd"] = Decimal(str(cost_usd))

        if usage:
            for field in (
                "input_tokens",
                "output_tokens",
                "cache_creation_input_tokens",
                "cache_read_input_tokens",
            ):
                value = usage.get(field)
                if isinstance(value, int):
                    item[field] = value

        try:
            self.table.put_item(Item=item)
            logger.info(
                f"📊 Recorded usage: user={user_id} session={session_id} "
                f"msg={message_seq} turn={turn_seq} model={model} cost={cost_usd}"
            )
            return True
        except Exception as e:
            logger.warning(f"⚠️  Failed to record usage to DynamoDB: {e}")
            return False

    def query_user_usage(self, user_id: str, session_id: Optional[str] = None) -> dict[str, Any]:
        """
        Query usage records for a user, optionally scoped to one session.

        Args:
            user_id: Cognito sub of the user
            session_id: Optional session ID to filter by

        Returns:
            Dict with items, total_cost_usd, and item/session counts.
        """
        from boto3.dynamodb.conditions import Key

        key_condition = Key("pk").eq(f"USER#{user_id}")
        if session_id:
            key_condition = key_condition & Key("sk").begins_with(f"SESSION#{session_id}#")

        items: list[dict] = []
        kwargs: dict[str, Any] = {"KeyConditionExpression": key_condition}

        while True:
            response = self.table.query(**kwargs)
            items.extend(response.get("Items", []))
            last_key = response.get("LastEvaluatedKey")
            if not last_key:
                break
            kwargs["ExclusiveStartKey"] = last_key

        total_cost = sum(Decimal(str(i.get("cost_usd", 0))) for i in items)

        return {
            "user_id": user_id,
            "session_id": session_id,
            "items": items,
            "item_count": len(items),
            "session_count": len({i.get("session_id") for i in items}),
            "total_cost_usd": float(total_cost),
        }


_usage_tracker: Optional[UsageTracker] = None


def get_usage_tracker() -> UsageTracker:
    """Get the global UsageTracker singleton."""
    global _usage_tracker
    if _usage_tracker is None:
        _usage_tracker = UsageTracker()
    return _usage_tracker
