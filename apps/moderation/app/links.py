"""Follows a link's redirects to its final address, so the API can apply its
link rules to where a link really leads (a harmless-looking page that
forwards to a blocked site). Never reads pages, never sends cookies, and
refuses private and internal network addresses at every hop - also enforced
by the pod's egress NetworkPolicy."""

from __future__ import annotations

import asyncio
import ipaddress
import socket
import time
from dataclasses import dataclass, field
from typing import Awaitable, Callable
from urllib.parse import urljoin, urlsplit

import httpx

from . import config

Resolver = Callable[[str], Awaitable[list[str]]]


@dataclass
class LinkResult:
    url: str
    final_url: str
    hops: list[str] = field(default_factory=list)
    error: str | None = None

    def as_dict(self) -> dict:
        return {"url": self.url, "finalUrl": self.final_url, "hops": self.hops, "error": self.error}


async def system_resolver(host: str) -> list[str]:
    infos = await asyncio.get_running_loop().getaddrinfo(host, None, type=socket.SOCK_STREAM)
    return sorted({info[4][0] for info in infos})


def is_public_address(address: str) -> bool:
    try:
        ip = ipaddress.ip_address(address.split("%")[0])
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return ip.is_global and not (ip.is_multicast or ip.is_reserved or ip.is_loopback or ip.is_link_local or ip.is_private)


async def _check_target(url: str, resolve: Resolver) -> str | None:
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https"):
        return "BAD_SCHEME"
    if parts.username or parts.password:
        return "CREDENTIALS_IN_URL"
    if parts.port not in (None, 80, 443):
        return "BAD_PORT"
    host = parts.hostname
    if not host:
        return "BAD_URL"
    try:
        ipaddress.ip_address(host.strip("[]"))
        literal = True
    except ValueError:
        literal = False
    try:
        addresses = [host.strip("[]")] if literal else await resolve(host)
    except (OSError, UnicodeError):
        return "DNS"
    if not addresses or not all(is_public_address(a) for a in addresses):
        return "PRIVATE_ADDRESS"
    return None


async def resolve_link(url: str, client: httpx.AsyncClient, resolve: Resolver = system_resolver) -> LinkResult:
    result = LinkResult(url=url, final_url=url)
    current = url
    deadline = time.monotonic() + config.LINK_TOTAL_SECONDS
    for _ in range(config.MAX_REDIRECTS + 1):
        problem = await _check_target(current, resolve)
        if problem:
            result.error = problem
            return result
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            result.error = "TIMEOUT"
            return result
        try:
            request = client.build_request("GET", current, headers={"User-Agent": config.USER_AGENT, "Accept": "*/*"})
            response = await asyncio.wait_for(client.send(request, follow_redirects=False, stream=True), timeout=min(remaining, config.LINK_TIMEOUT_SECONDS))
            await response.aclose()
        except (asyncio.TimeoutError, httpx.TimeoutException):
            result.error = "TIMEOUT"
            return result
        except httpx.HTTPError:
            result.error = "UNREACHABLE"
            return result
        location = response.headers.get("location")
        if response.is_redirect and location:
            current = urljoin(current, location.strip())
            result.hops.append(current)
            result.final_url = current
            continue
        return result
    result.error = "TOO_MANY_REDIRECTS"
    return result


async def resolve_links(urls: list[str], resolve: Resolver = system_resolver, transport: httpx.AsyncBaseTransport | None = None) -> list[LinkResult]:
    unique = list(dict.fromkeys(u.strip() for u in urls if u and u.strip()))[: config.MAX_LINKS]
    if not unique:
        return []
    async with httpx.AsyncClient(transport=transport, timeout=config.LINK_TIMEOUT_SECONDS, trust_env=False, cookies=None) as client:
        return list(await asyncio.gather(*(resolve_link(u, client, resolve) for u in unique)))
