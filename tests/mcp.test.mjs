import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../services/agent/src/server.mjs";

test("mcp tools/call works for generic AI clients", async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "t1",
        method: "tools/call",
        params: {
          name: "plan_personal_meal",
          arguments: { budget: 350, mood: "surprise me" }
        }
      })
    });
    const body = await response.json();
    assert.equal(body.jsonrpc, "2.0");
    assert.equal(body.result.success, true);
    assert.ok(body.result.data.recommendationId);
  } finally {
    server.close();
  }
});

test("mcp manager tools require a verified group access token", async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const createdResponse = await fetch(`${base}/api/group-sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ creatorId: "mcp-manager", headcount: 2 })
    });
    const created = await createdResponse.json();
    assert.ok(created.accessToken);

    const callMcp = async (name, args, token) => {
      const response = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "auth-1",
          method: "tools/call",
          params: { name, arguments: args }
        })
      });
      return response.json();
    };

    const swapWithoutToken = await callMcp("apply_group_swap", {
      sessionId: created.sessionId,
      actorId: "mcp-manager",
      optionId: "option-any",
      suggestionId: "swap-any"
    });
    assert.equal(swapWithoutToken.result.success, false);
    assert.match(swapWithoutToken.result.error.message, /verified group access token/);

    const swapWithWrongToken = await callMcp(
      "apply_group_swap",
      {
        sessionId: created.sessionId,
        actorId: "mcp-manager",
        optionId: "option-any",
        suggestionId: "swap-any"
      },
      "not-a-real-token"
    );
    assert.equal(swapWithWrongToken.result.success, false);
    assert.match(swapWithWrongToken.result.error.message, /verified group access token/);

    const privateViewWithoutToken = await callMcp("get_group_meal_session", {
      sessionId: created.sessionId,
      actorId: "mcp-manager"
    });
    assert.equal(privateViewWithoutToken.result.success, false);
    assert.match(privateViewWithoutToken.result.error.message, /verified group access token/);

    const ranked = await callMcp(
      "rank_group_meal",
      { sessionId: created.sessionId, actorId: "someone-else" },
      created.accessToken
    );
    assert.equal(ranked.result.success, true);
    assert.equal(ranked.result.data.state, "awaiting_manager");
  } finally {
    server.close();
  }
});
