document.addEventListener('DOMContentLoaded', function () {
  var mapEl = document.getElementById('gpsMap');
  var busInfo = document.getElementById('trackBusInfo');
  var updatedAt = document.getElementById('trackUpdatedAt');
  var liveBadge = document.getElementById('trackLiveBadge');
  var alertBox = document.getElementById('trackAlert');
  var notice = document.getElementById('trackNotice');
  var linkWrap = document.getElementById('trackMapLink');
  var openLink = document.getElementById('openGoogleMapsLink');

  var apiKey = '';
  var jsApiFailed = false;
  var map = null;
  var marker = null;
  var infoWindow = null;
  var iframe = null;
  var lastRenderedKey = '';

  var DEFAULT_CENTER = { lat: 5.6037, lng: -0.1870 };

  function formatTime(iso) {
    if (!iso) return '';
    return window.Apex.formatAccraDateTime(iso);
  }

  function loadGoogleMapsScript() {
    return new Promise(function (resolve) {
      if (window.google && window.google.maps) return resolve(true);
      window.initApexTransitMap = function () { resolve(true); };
      window.gm_authFailure = function () {
        jsApiFailed = true;
        map = null;
        marker = null;
        resolve(false);
      };
      var script = document.createElement('script');
      script.src = 'https://maps.googleapis.com/maps/api/js?key=' + encodeURIComponent(apiKey) + '&callback=initApexTransitMap';
      script.async = true;
      script.defer = true;
      script.onerror = function () {
        jsApiFailed = true;
        resolve(false);
      };
      document.head.appendChild(script);
    });
  }

  function renderIframeMap(lat, lng, hasGps) {
    var query = hasGps ? lat + ',' + lng : 'Ghana';
    var zoom = hasGps ? 15 : 7;
    var src = 'https://maps.google.com/maps?q=' + encodeURIComponent(query) + '&z=' + zoom + '&output=embed';
    var key = 'iframe:' + src;
    if (lastRenderedKey === key && iframe) return;
    lastRenderedKey = key;
    mapEl.textContent = '';
    iframe = document.createElement('iframe');
    iframe.title = 'Apex Transit Google Map';
    iframe.src = src;
    iframe.style.width = '100%';
    iframe.style.height = '480px';
    iframe.style.border = '0';
    iframe.loading = 'lazy';
    iframe.allowFullscreen = true;
    mapEl.appendChild(iframe);
  }

  function renderJsMap(lat, lng, hasGps, busName, plate) {
    if (!window.google || !window.google.maps) {
      renderIframeMap(lat, lng, hasGps);
      return;
    }
    var pos = hasGps ? { lat: lat, lng: lng } : DEFAULT_CENTER;
    if (!map) {
      map = new window.google.maps.Map(mapEl, {
        center: pos,
        zoom: hasGps ? 15 : 7,
        mapTypeId: 'roadmap',
        mapTypeControl: true,
        streetViewControl: true,
        fullscreenControl: true,
        zoomControl: true,
      });
      marker = new window.google.maps.Marker({
        map: map,
        position: pos,
        title: busName,
        visible: hasGps,
      });
      infoWindow = new window.google.maps.InfoWindow();
      marker.addListener('click', function () {
        infoWindow.open({ anchor: marker, map: map });
      });
    }
    if (hasGps) {
      marker.setPosition(pos);
      marker.setVisible(true);
      map.panTo(pos);
      var content = '<strong>' + busName + '</strong>' + (plate ? ' (' + plate + ')' : '') +
        '<br><small>Updated: ' + formatTime(updatedAt.dataset.iso || '') + '</small>';
      infoWindow.setContent(content);
      infoWindow.open({ anchor: marker, map: map });
      lastRenderedKey = 'js:' + lat + ',' + lng;
    } else if (lastRenderedKey !== 'js:none') {
      marker.setVisible(false);
      map.setCenter(DEFAULT_CENTER);
      map.setZoom(7);
      infoWindow.close();
      lastRenderedKey = 'js:none';
    }
  }

  async function refresh() {
    try {
      var data = await window.Apex.apiFetch('/api/tracking');
      var bus = data.bus || {};
      var gps = bus.gps || null;
      var hasGps = Boolean(gps && Number.isFinite(Number(gps.lat)) && Number.isFinite(Number(gps.lng)));
      var lat = hasGps ? Number(gps.lat) : DEFAULT_CENTER.lat;
      var lng = hasGps ? Number(gps.lng) : DEFAULT_CENTER.lng;

      var name = bus.name || 'Apex Transit Bus';
      busInfo.textContent = name + (bus.plateNumber ? '  •  ' + bus.plateNumber : '') +
        (Number.isFinite(bus.availableSeats) ? '  •  ' + bus.availableSeats + ' seats available' : '');

      if (hasGps && gps.updatedAt) {
        updatedAt.dataset.iso = gps.updatedAt;
        updatedAt.textContent = 'Location updated: ' + formatTime(gps.updatedAt);
        liveBadge.classList.remove('d-none');
        notice.classList.add('d-none');
        linkWrap.classList.remove('d-none');
        openLink.href = 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(lat + ',' + lng);
      } else {
        updatedAt.textContent = 'No GPS update yet';
        liveBadge.classList.add('d-none');
        notice.classList.remove('d-none');
        notice.textContent = 'The bus location has not been shared yet. Check back shortly or contact support.';
        linkWrap.classList.add('d-none');
      }

      window.Apex.hideAlert(alertBox);
      if (apiKey && !jsApiFailed) {
        renderJsMap(lat, lng, hasGps, name, bus.plateNumber || '');
      } else {
        renderIframeMap(lat, lng, hasGps);
      }
    } catch (err) {
      window.Apex.showAlert(alertBox, err.message, 'danger');
    }
  }

  (async function init() {
    try {
      var cfg = await window.Apex.apiFetch('/api/config/public');
      apiKey = cfg.googleMapsApiKey || '';
    } catch (err) {
      apiKey = '';
    }
    if (apiKey) {
      await loadGoogleMapsScript();
    }
    await refresh();
    setInterval(refresh, 15000);
  })();
});
