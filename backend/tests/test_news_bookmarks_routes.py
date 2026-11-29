"""News bookmark routes: save, list and remove stories on the reading list (no network)."""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.engine.services.reading_list_store import ReadingListStore, SavedArticle
from showme.server_routes import news_bookmarks


@pytest.fixture(autouse=True)
def _clean_store():
    ReadingListStore().clear()
    yield
    ReadingListStore().clear()


@pytest.fixture()
def client() -> TestClient:
    app = FastAPI()
    news_bookmarks.register(app, None)  # deps are unused by the bookmark routes
    return TestClient(app)


def _body(**over):
    base = {
        "url": "https://news.example/fed-cuts-rates",
        "title": "Fed cuts rates",
        "source": "news.example",
        "published_utc": "2026-11-29T10:00:00+00:00",
    }
    base.update(over)
    return base


def test_post_saves_a_bookmark_and_get_lists_it(client: TestClient) -> None:
    res = client.post("/api/news/bookmarks", json=_body())
    assert res.status_code == 200
    item = res.json()["item"]
    assert item["title"] == "Fed cuts rates"
    assert len(item["article_id"]) == 16

    listed = client.get("/api/news/bookmarks").json()
    assert listed["count"] == 1
    assert listed["items"][0]["url"] == "https://news.example/fed-cuts-rates"


def test_plain_reading_list_items_are_not_bookmarks(client: TestClient) -> None:
    ReadingListStore().save(
        SavedArticle(article_id="", url="https://news.example/read-later", title="Read later")
    )
    assert client.get("/api/news/bookmarks").json()["count"] == 0


def test_only_http_links_can_be_bookmarked(client: TestClient) -> None:
    res = client.post("/api/news/bookmarks", json=_body(url="javascript:alert(1)"))
    assert res.status_code == 400
    assert client.get("/api/news/bookmarks").json()["count"] == 0


def test_title_is_required(client: TestClient) -> None:
    res = client.post("/api/news/bookmarks", json=_body(title=""))
    assert res.status_code == 422


def test_delete_removes_a_bookmark_once(client: TestClient) -> None:
    article_id = client.post("/api/news/bookmarks", json=_body()).json()["item"]["article_id"]
    first = client.delete(f"/api/news/bookmarks/{article_id}").json()
    assert first == {"article_id": article_id, "deleted": True}
    second = client.delete(f"/api/news/bookmarks/{article_id}").json()
    assert second["deleted"] is False


def test_delete_rejects_malformed_ids(client: TestClient) -> None:
    res = client.delete("/api/news/bookmarks/not-a-hash")
    assert res.status_code == 422


def test_bookmarking_a_read_later_item_keeps_its_status_and_tags(client: TestClient) -> None:
    url = "https://news.example/read-later-read"
    ReadingListStore().save(
        SavedArticle(
            article_id="", url=url, title="Read later", tags=["macro"], status="read",
            read_utc="2026-11-28T08:00:00+00:00",
        )
    )
    res = client.post("/api/news/bookmarks", json=_body(url=url, title="Read later"))
    assert res.status_code == 200
    kept = ReadingListStore().get(res.json()["item"]["article_id"])
    assert kept is not None
    assert kept.status == "read"
    assert kept.read_utc == "2026-11-28T08:00:00+00:00"
    assert set(kept.tags) == {"macro", "bookmark"}


def test_removing_a_bookmark_keeps_a_read_item_on_the_reading_list(client: TestClient) -> None:
    url = "https://news.example/read-and-bookmarked"
    ReadingListStore().save(
        SavedArticle(article_id="", url=url, title="Read and bookmarked", status="read")
    )
    article_id = client.post(
        "/api/news/bookmarks", json=_body(url=url, title="Read and bookmarked")
    ).json()["item"]["article_id"]

    res = client.delete(f"/api/news/bookmarks/{article_id}").json()
    assert res["deleted"] is False
    assert res["kept_saved_article"] is True
    kept = ReadingListStore().get(article_id)
    assert kept is not None
    assert kept.status == "read"
    assert "bookmark" not in kept.tags
    assert client.get("/api/news/bookmarks").json()["count"] == 0


def test_delete_never_touches_a_plain_reading_list_item(client: TestClient) -> None:
    url = "https://news.example/plain-read-later"
    ReadingListStore().save(SavedArticle(article_id="", url=url, title="Plain"))
    article_id = ReadingListStore().list(limit=5)[0].article_id
    res = client.delete(f"/api/news/bookmarks/{article_id}").json()
    assert res["deleted"] is False
    assert ReadingListStore().get(article_id) is not None


def test_bookmarks_older_than_the_newest_200_saved_rows_are_still_listed(
    client: TestClient,
) -> None:
    client.post("/api/news/bookmarks", json=_body(url="https://news.example/old-bookmark"))
    for i in range(205):
        ReadingListStore().save(
            SavedArticle(article_id="", url=f"https://news.example/later-{i}", title=f"Later {i}")
        )
    listed = client.get("/api/news/bookmarks").json()
    assert listed["count"] == 1
    assert listed["items"][0]["url"] == "https://news.example/old-bookmark"
