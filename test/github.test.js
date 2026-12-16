"use strict";

// The real HTTP client against a local HTTP server: method, path, query,
// headers, 204 handling and error responses are all exercised over the wire.

const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");

const { createClient } = require("../src/github");
const { jsonResponse } = require("./helpers");

// Run a handler-backed HTTP server and hand its base URL to the test body.
async function withServer(handler, run) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      requests.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8")
      });
      handler(request, response);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    return await run("http://127.0.0.1:" + port, requests);
  } finally {
    // An aborted request may leave a socket behind; do not let the test hang.
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("the client speaks the GitHub REST contract over HTTP", async () => {
  await withServer(
    (request, response) => {
      if (request.method === "GET" && request.url === "/user") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ login: "bot" }));
        return;
      }
      if (request.method === "GET" && request.url === "/user/repository_invitations?page=2&per_page=100") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify([{ id: 7 }]));
        return;
      }
      if (request.method === "PATCH" && request.url === "/user/repository_invitations/42") {
        // 204 No Content, the acceptance answer.
        response.writeHead(204);
        response.end();
        return;
      }
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ message: "unexpected" }));
    },
    async (baseUrl, requests) => {
      const client = createClient({ token: "t0ken", baseUrl });
      assert.equal((await client.getAuthenticatedUser()).login, "bot");
      assert.deepEqual(await client.listInvitations(2, 100), [{ id: 7 }]);
      assert.equal(await client.acceptInvitation(42), null);

      assert.equal(requests[0].headers.authorization, "Bearer t0ken");
      assert.equal(requests[0].headers.accept, "application/vnd.github+json");
      assert.equal(requests[0].headers["x-github-api-version"], "2022-11-28");
      assert.match(requests[0].headers["user-agent"], /github-invitations-reconciler/);
    }
  );
});

test("an HTTP error carries the status and the GitHub message, never the token", async () => {
  await withServer(
    (request, response) => {
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ message: "Bad credentials" }));
    },
    async (baseUrl) => {
      const client = createClient({ token: "t0ken", baseUrl });
      await assert.rejects(client.getAuthenticatedUser(), (err) => {
        assert.match(err.message, /401/);
        assert.match(err.message, /Bad credentials/);
        assert.ok(!err.message.includes("t0ken"));
        return true;
      });
    }
  );
});

test("a non-JSON error body is bounded in the diagnostic", async () => {
  await withServer(
    (request, response) => {
      response.writeHead(502);
      response.end("a".repeat(5000));
    },
    async (baseUrl) => {
      const client = createClient({ token: "t0ken", baseUrl });
      await assert.rejects(client.listInvitations(1, 100), (err) => {
        assert.match(err.message, /502/);
        assert.ok(err.message.length < 300);
        return true;
      });
    }
  );
});

test("a request that never answers times out", async () => {
  await withServer(
    () => {
      // Never respond.
    },
    async (baseUrl) => {
      const client = createClient({ token: "t0ken", baseUrl, timeoutMs: 50 });
      await assert.rejects(client.listInvitations(1, 100), /timed out after 50ms/);
    }
  );
});

test("a stalled response body times out too", async () => {
  await withServer(
    (request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      // Headers and a partial body, then nothing: the body read must be
      // covered by the same timeout as the request.
      response.write("[");
    },
    async (baseUrl) => {
      const client = createClient({ token: "t0ken", baseUrl, timeoutMs: 50 });
      await assert.rejects(client.listInvitations(1, 100), /timed out after 50ms/);
    }
  );
});

test("a token echoed in an error response is redacted", async () => {
  await withServer(
    (request, response) => {
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ message: "Bad credentials for t0ken" }));
    },
    async (baseUrl) => {
      const client = createClient({ token: "t0ken", baseUrl });
      await assert.rejects(client.getAuthenticatedUser(), (err) => {
        assert.ok(!err.message.includes("t0ken"));
        assert.match(err.message, /<redacted>/);
        return true;
      });
    }
  );
});

test("a token echoed by a transport error is redacted", async () => {
  const client = createClient({
    token: "t0ken",
    fetch: async () => {
      throw new Error("connect failed for Bearer t0ken");
    }
  });
  await assert.rejects(client.listInvitations(1, 100), (err) => {
    assert.ok(!err.message.includes("t0ken"));
    assert.match(err.message, /<redacted>/);
    return true;
  });
});

test("a token echoed in an unexpected /user response is redacted", async () => {
  const client = createClient({
    token: "t0ken",
    fetch: async () => jsonResponse({ login: 42, echo: "t0ken" })
  });
  await assert.rejects(client.getAuthenticatedUser(), (err) => {
    assert.ok(!err.message.includes("t0ken"));
    assert.match(err.message, /<redacted>/);
    return true;
  });
});

test("redaction happens before truncation", async () => {
  // The token straddles the 200-character diagnostic limit: truncating first
  // would leave the fragment "t0k" behind.
  await withServer(
    (request, response) => {
      response.writeHead(500);
      response.end("x".repeat(195) + "t0ken" + "y".repeat(50));
    },
    async (baseUrl) => {
      const client = createClient({ token: "t0ken", baseUrl });
      await assert.rejects(client.listInvitations(1, 100), (err) => {
        assert.ok(!err.message.includes("t0k"), err.message);
        assert.ok(!err.message.includes("t0ken"), err.message);
        return true;
      });
    }
  );
});
