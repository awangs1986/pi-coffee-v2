    // This opt-in PI Coffee method is not part of Cua's protocol. Limit it
    // to a specific controller's busctl children, in its private, nested,
    // software-only KWin. It cannot read the output or other surfaces.
    Q_SCRIPTABLE QString CoffeeWindowPng(const QString &uuid, quint32 pid)
    {
        const int controller = qEnvironmentVariableIntValue("PI_COFFEE_PRIVATE_CONTROLLER");
        if (controller <= 1 || !calledFromDBus()) return "disconnected";
        const auto args = QCoreApplication::arguments();
        const int x11 = args.indexOf("--x11-display");
        const auto display = qEnvironmentVariable("DISPLAY");
        const bool nested = x11 >= 0 && display.startsWith(':')
            && args.value(x11 + 1) == display && args.contains("wayland-coffee");
        if (!args.contains("--virtual") && !nested) return "not_virtual";
        if (!KWin::effects || KWin::effects->isOpenGLCompositing()) return "native";
        if (KWin::effects->isScreenLocked()) return "locked";
        auto *bus = connection().interface();
        if (!bus) {
            return "unavailable";
        }
        const auto sender = message().service();
        const auto uid = bus->serviceUid(sender);
        const auto child = bus->servicePid(sender);
        if (!uid.isValid() || uid.value() != getuid() || !child.isValid() || !child.value()) {
            return "untrusted";
        }
        const auto proc = QStringLiteral("/proc/%1/").arg(child.value());
        QFile status(proc + "status");
        if (QFileInfo(proc + "exe").canonicalFilePath() != QStringLiteral("/usr/bin/busctl")
            || !status.open(QIODevice::ReadOnly)
            || !status.readAll().contains(QByteArray("\nPPid:\t") + QByteArray::number(controller) + "\n")
            || bus->servicePid(sender).value() != child.value()) {
            return "untrusted";
        }

        auto *target = windowFor(uuid);
        if (!target || !pid || target->pid() != static_cast<pid_t>(pid)
            || !target->isClient() || target->isDeleted() || target->isMinimized()
            || !target->isShown() || !target->isOnCurrentDesktop() || !target->isOnCurrentActivity()) {
            return "gone";
        }
        auto *surface = target->surface();
        if (!surface || !surface->isMapped() || !surface->above().isEmpty() || !surface->below().isEmpty()
            || surface->bufferTransform().kind() != KWin::OutputTransform::Normal) {
            return "composite";
        }
        auto *buffer = surface->buffer();
        if (!buffer || !buffer->shmAttributes()) {
            return "unsupported";
        }
        const auto size = buffer->size();
        const auto frame = target->frameGeometry().toRect();
        const auto area = target->bufferGeometry().toRect();
        if (size.isEmpty() || static_cast<qint64>(size.width()) * size.height() > 6000000
            || frame.isEmpty() || static_cast<qint64>(frame.width()) * frame.height() > 6000000
            || size != area.size() || (!area.contains(frame) && !frame.contains(area))
            || surface->bufferSourceBox() != QRectF(QPointF(), size)) {
            return "geometry";
        }
        QImage copy;
        {
            const KWin::GraphicsBufferView view(buffer);
            if (view.isNull() || !view.image() || view.image()->size() != size) {
                return "unavailable";
            }
            // Keep window coordinates. Server decorations are outside the
            // client's surface, so leave those margins transparent.
            copy = QImage(frame.size(), QImage::Format_ARGB32_Premultiplied);
            if (copy.isNull()) return "unavailable";
            copy.fill(Qt::transparent);
            QPainter painter(&copy);
            painter.drawImage(area.topLeft() - frame.topLeft(), *view.image());
        }
        QBuffer png;
        if (!png.open(QIODevice::WriteOnly) || !copy.save(&png, "PNG") || png.size() > 8 * 1024 * 1024) {
            return "unavailable";
        }
        return QString::fromLatin1(png.data().toBase64());
    }
