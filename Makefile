include $(TOPDIR)/rules.mk

LUCI_TITLE:=LuCI Mesh Topology Viewer
LUCI_DEPENDS:=+luci-base +curl +iw +lldpd +ucode +ucode-mod-fs +ucode-mod-uci
PKG_LICENSE:=Apache-2.0
PKG_MAINTAINER:=dc0d32
PKG_VERSION:=1.0.0
PKG_RELEASE:=1

include $(TOPDIR)/feeds/luci/luci.mk

define Package/luci-app-mesh-topology/conffiles
/etc/config/mesh-topology
endef

# call BuildPackage - OpenWrt buildroot signature
$(eval $(call BuildPackage,luci-app-mesh-topology))
