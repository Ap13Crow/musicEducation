import asyncio

import httpx

from app.links import is_public_address, resolve_links


def run(coro):
    return asyncio.run(coro)


async def public_dns(host):
    return {"evil.example": ["10.0.0.5"], "rebind.example": ["93.184.216.34", "127.0.0.1"]}.get(host, ["93.184.216.34"])


def transport(routes):
    def handler(request: httpx.Request):
        target = routes.get(str(request.url))
        if target is None:
            return httpx.Response(200, text="page")
        return httpx.Response(301, headers={"location": target})

    return httpx.MockTransport(handler)


def test_public_addresses_only():
    assert is_public_address("93.184.216.34")
    for private in ["10.1.2.3", "192.168.1.1", "172.16.0.1", "127.0.0.1", "169.254.169.254", "::1", "fd00::1", "100.64.0.1", "::ffff:10.0.0.1", "0.0.0.0", "nonsense"]:
        assert not is_public_address(private), private


def test_follows_redirects_to_the_final_address():
    routes = {"https://short.example/x": "https://middle.example/y", "https://middle.example/y": "/final?z=1"}
    [result] = run(resolve_links(["https://short.example/x"], public_dns, transport(routes)))
    assert result.error is None
    assert result.final_url == "https://middle.example/final?z=1"
    assert result.hops == ["https://middle.example/y", "https://middle.example/final?z=1"]


def test_refuses_internal_addresses_at_every_hop():
    routes = {"https://ok.example/": "http://evil.example/admin"}
    [result] = run(resolve_links(["https://ok.example/"], public_dns, transport(routes)))
    assert result.error == "PRIVATE_ADDRESS"
    assert result.final_url == "http://evil.example/admin"
    [literal] = run(resolve_links(["http://169.254.169.254/latest/meta-data"], public_dns, transport({})))
    assert literal.error == "PRIVATE_ADDRESS"
    [mixed] = run(resolve_links(["https://rebind.example/"], public_dns, transport({})))
    assert mixed.error == "PRIVATE_ADDRESS"


def test_refuses_odd_schemes_ports_and_credentials():
    results = run(resolve_links(["ftp://a.example/f", "https://a.example:8443/", "https://user:pw@a.example/"], public_dns, transport({})))
    assert [r.error for r in results] == ["BAD_SCHEME", "BAD_PORT", "CREDENTIALS_IN_URL"]


def test_stops_redirect_loops():
    routes = {"https://loop.example/a": "https://loop.example/b", "https://loop.example/b": "https://loop.example/a"}
    [result] = run(resolve_links(["https://loop.example/a"], public_dns, transport(routes)))
    assert result.error == "TOO_MANY_REDIRECTS"


def test_check_endpoint_reports_links(client):
    from app.main import app

    app.state.resolver = public_dns
    app.state.transport = transport({"https://bit.example/x": "https://casino.example/"})
    body = client.post("/v1/check", json={"text": "Look", "links": ["https://bit.example/x", "https://bit.example/x"]}).json()
    assert body["links"] == [{"url": "https://bit.example/x", "finalUrl": "https://casino.example/", "hops": ["https://casino.example/"], "error": None}]
