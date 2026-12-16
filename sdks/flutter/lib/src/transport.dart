import 'dart:async';
import 'dart:convert';
import 'dart:io';

typedef Reply = ({int status, String body});

/// Throws when there is no answer.
typedef Transport = Future<Reply> Function(String method, Uri url, {required String sdkKey, String? body});

class HttpTransport {
  final _http = HttpClient()..connectionTimeout = const Duration(seconds: 15);

  Future<Reply> send(String method, Uri url, {required String sdkKey, String? body}) async {
    final request = await _http.openUrl(method, url);
    try {
      request.followRedirects = false;
      request.headers.set(HttpHeaders.authorizationHeader, 'Bearer $sdkKey');
      if (body != null) {
        request.headers.contentType = ContentType.json;
        request.add(utf8.encode(body));
      }
      final response = await request.close().timeout(const Duration(seconds: 30));
      final text = await utf8.decodeStream(response).timeout(const Duration(seconds: 30));
      return (status: response.statusCode, body: text);
    } catch (_) {
      request.abort();
      rethrow;
    }
  }
}
